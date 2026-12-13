// Sources: size lookups when a list leaves sizes out, and opening each file.
import { Buffer } from 'node:buffer';
import { ProtocolError } from './protocol.js';

// A Worker can wait on response headers from only six connections at once.
const LOOKUP_CONCURRENCY = 6;
const message = (e) => String(e?.message ?? e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function urlSize(file) {
  let res;
  try {
    res = await fetch(file.url, { headers: { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' } });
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
export async function sizes(files) {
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
      out[i] = await urlSize(files[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, todo.length) }, worker));
  return out;
}

// open resolves to { data } or { body }. A URL gets three tries, except
// after a 4xx other than 429, which won't change.
export async function open(file, signal) {
  if (file.data !== undefined) return { data: new Uint8Array(Buffer.from(file.data, 'base64')) };
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(200 << (attempt - 1));
    signal?.throwIfAborted();
    let res;
    try {
      res = await fetch(file.url, { headers: { 'Accept-Encoding': 'identity' }, signal });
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
