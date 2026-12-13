// Sources: size lookups when a list leaves sizes out, and opening each file.
import { Buffer } from 'node:buffer';
import { ProtocolError } from './protocol.js';
import { IDLE_MS } from './zip.js';

// A Worker can wait on response headers from only six connections at once.
const LOOKUP_CONCURRENCY = 6;
const message = (e) => String(e?.message ?? e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// fetchWithin fetches url, giving up if no headers arrive in ms. Once they
// do, only signal can stop the body.
async function fetchWithin(url, init, signal, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`no answer in ${ms} ms`)), ms);
  signal?.addEventListener('abort', () => ac.abort(signal.reason), { once: true });
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } catch (e) {
    throw ac.signal.aborted ? ac.signal.reason : e;
  } finally {
    clearTimeout(timer);
  }
}

async function urlSize(file, headerMs) {
  let res;
  try {
    res = await fetchWithin(file.url, { headers: { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' } }, undefined, headerMs);
  } catch (e) {
    throw new ProtocolError(422, 'size_unknown', `${file.name}: size lookup failed: ${message(e)}`);
  }
  res.body?.cancel().catch(() => {});
  if (res.status === 206) {
    const cr = res.headers.get('content-range') || '';
    const n = Number(cr.slice(cr.lastIndexOf('/') + 1));
    if (cr.includes('/') && cr.slice(cr.lastIndexOf('/') + 1) !== '' && Number.isSafeInteger(n) && n >= 0) return n;
    throw new ProtocolError(422, 'size_unknown', `${file.name}: unreadable Content-Range "${cr}"`);
  }
  // Only an empty object can't satisfy bytes=0-0. R2 sends no Content-Range; S3 sends "bytes */0".
  if (res.status === 416) return 0;
  if (res.status === 200 && res.headers.has('content-length')) return Number(res.headers.get('content-length'));
  throw new ProtocolError(422, 'size_unknown', `${file.name}: size lookup returned ${res.status}`);
}

// sizes returns each file's size, looking up the ones the list left out.
export async function sizes(files, { headerMs = IDLE_MS } = {}) {
  const out = new Array(files.length);
  const todo = [];
  files.forEach((f, i) => {
    if (f.size !== null) out[i] = f.size;
    else if (f.data !== undefined) out[i] = f.dataLength;
    else todo.push(i);
  });
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const i = todo[next++];
      out[i] = await urlSize(files[i], headerMs);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, todo.length) }, worker));
  return out;
}

// open resolves to { data } or { body }. A URL gets three tries, except
// after a 4xx other than 429, which won't change. A try that gets no
// headers in headerMs fails.
export async function open(file, signal, { headerMs = IDLE_MS } = {}) {
  if (file.data !== undefined) return { data: new Uint8Array(Buffer.from(file.data, 'base64')) };
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(200 << (attempt - 1));
    signal?.throwIfAborted();
    let res;
    try {
      res = await fetchWithin(file.url, { headers: { 'Accept-Encoding': 'identity' } }, signal, headerMs);
    } catch (e) {
      if (signal?.aborted) throw e;
      last = e;
      continue;
    }
    if (res.status === 200) return res.body ? { body: res.body } : { data: new Uint8Array(0) };
    res.body?.cancel().catch(() => {});
    last = new Error(`source returned ${res.status}`);
    if (res.status < 500 && res.status !== 429) break;
  }
  throw last;
}
