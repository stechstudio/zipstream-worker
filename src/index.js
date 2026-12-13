// zipstream-worker: a Cloudflare Worker that speaks zipstream hand-off protocol
// v1, the same as zipstream-server in service mode. An app POSTs a signed file
// list; the visitor GETs the zip, built on the fly from the files' URLs.
import pkg from '../package.json';
import { secretFor } from './apps.js';
import { sendCallback } from './callback.js';
import { Fanout } from './fanout.js';
import { ProtocolError, contentDisposition, decode, keyOf, refuse, tooLarge, utf8, verify } from './protocol.js';
import { open, sizes } from './sources.js';
import { Put, withoutQuery } from './target.js';
import { keep, take } from './tickets.js';
import { Out, predictSize, streamZip } from './zip.js';

export { Tickets } from './tickets.js';

export const BUILD = `worker-${pkg.version}`;
const TTL_MS = 5 * 60 * 1000;
// The protocol allows 64 MiB, but parsing a list over about 40 MiB runs a
// Worker out of memory. 32 MiB holds 20,000 to 50,000 files with presigned URLs.
const MAX_LIST = 32 << 20;
// After its visitor leaves, a Worker has 30 seconds to finish up. A cache gets
// this long to finish, which leaves time for the callback.
const CACHE_GRACE_MS = 15 * 1000;
const CALLBACK_MS = 25 * 1000;

const message = (e) => String(e?.message ?? e);
const json = (body, status = 200) => Response.json(body, { status });
const log = (fields) => console.log(JSON.stringify(fields));

function newId() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function entriesFor(list, sz) {
  return [
    ...list.files.map((f, i) => ({ name: utf8(f.name), size: sz[i], comment: utf8(f.comment), dir: false, label: f.name })),
    ...list.directories.map((d) => ({ name: utf8(d), size: 0, comment: new Uint8Array(0), dir: true, label: d })),
  ];
}

// A Worker waits on headers from at most six connections; uploads hold one
// each for their whole length. Keep sources and uploads within six.
const depthFor = (uploads) => Math.min(4, 5 - uploads);

const failed = (msg) => ({ status: 'failed', error: msg });

// Cloudflare cuts off any request body a Worker sends past 100 MiB, so a
// bigger zip can't go to a target in one PUT.
export const MAX_UPLOAD = 100 * 1024 * 1024;

// uploadTooLarge says why a zip of size bytes can't go to target t, or returns null.
function uploadTooLarge(t, size) {
  return tooLarge(t, size) ?? (size > MAX_UPLOAD ? `zip is ${size} bytes; a Cloudflare Worker can upload at most ${MAX_UPLOAD}` : null);
}

// Cloudflare stops a download after 300 seconds of CPU (cpu_ms in
// wrangler.jsonc). Measured: about 2.4 CPU seconds per GiB, plus about 3 ms per
// file. Refuse a zip that would need over 225 seconds, so the app builds it
// instead of the visitor getting a cut-off download. One file of about 100 GB
// fits; each 10,000 files take as much as about 13 GB.
const CPU_MS_PER_GIB = 2400;
const CPU_MS_PER_FILE = 3;
const CPU_BUDGET_MS = 225_000;

// cpuTooHigh says why a zip of size bytes in files files can't finish, or returns null.
export function cpuTooHigh(size, files) {
  const ms = (size / 2 ** 30) * CPU_MS_PER_GIB + files * CPU_MS_PER_FILE;
  return ms > CPU_BUDGET_MS ? `zip is ${size} bytes in ${files} files; a Cloudflare Worker can't build it within its CPU limit` : null;
}

// openCache starts the cache copy, or says why there won't be one.
function openCache(t, size) {
  const msg = uploadTooLarge(t, size);
  return msg ? { result: failed(msg) } : { put: new Put(t, size) };
}

// finishCache commits the cache if it got the whole zip, and aborts it otherwise.
async function finishCache(sink, put, streamErr) {
  if (sink.dead) {
    put.abort();
    return failed(message(sink.err));
  }
  if (streamErr) {
    put.abort();
    return failed(message(streamErr));
  }
  try {
    await withTimeout(put.commit(), CACHE_GRACE_MS, 'the cache upload did not finish');
    return { status: 'completed', error: null };
  } catch (e) {
    put.abort();
    return failed(message(e));
  }
}

function withTimeout(p, ms, msg) {
  let timer;
  return Promise.race([p, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(msg)), ms)))]).finally(() =>
    clearTimeout(timer),
  );
}

async function create(request, env) {
  if (Number(request.headers.get('content-length') || 0) > MAX_LIST) throw new ProtocolError(413, 'too_large', 'list over 32 MiB');
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_LIST) throw new ProtocolError(413, 'too_large', 'list over 32 MiB');
  const text = new TextDecoder().decode(body);
  const key = keyOf(text);
  const secret = secretFor(env, key);
  if (!secret) throw new ProtocolError(401, 'unknown_key', `no app with key ${JSON.stringify(key)}`);
  await verify(secret, request.headers.get('x-zipstream-timestamp'), request.headers.get('x-zipstream-signature'), body);
  const list = decode(text);
  if (list.files.some((f) => f.path) || list.cache?.path || list.save?.path) {
    throw new ProtocolError(422, 'bad_path', "this server is in service mode and can't read or write local files");
  }

  const sz = await sizes(list.files);
  const size = predictSize(entriesFor(list, sz), utf8(list.comment));
  const id = newId();
  if (list.save) return save(list, sz, size, id);
  const msg = cpuTooHigh(size, list.files.length);
  if (msg) throw new ProtocolError(422, 'too_large', msg);
  await keep(env.TICKETS, id, utf8(JSON.stringify({ list, sizes: sz, size })), TTL_MS);
  const reply = { id, size, sizes: sz };
  // Tell the app now when the cache won't fit, so it can use another server.
  const skip = list.cache && uploadTooLarge(list.cache, size);
  if (skip) reply.cache = failed(skip);
  return json(reply, 201);
}

// save writes the zip to list.save and replies once it is there. If the app
// hangs up first, the Worker stops and nothing appears.
async function save(list, sz, size, id) {
  const msg = uploadTooLarge(list.save, size);
  // size lets the app tell whether it can write the zip itself.
  if (msg) throw new ProtocolError(422, 'target_too_large', msg, { size });
  const start = Date.now();
  const ac = new AbortController();
  const f = new Fanout({ onStop: (err) => ac.abort(err) });
  const sw = new Put(list.save, size);
  f.add(sw, true);
  let cache = null;
  let cw = null;
  let cs = null;
  if (list.cache) {
    const c = openCache(list.cache, size);
    if (c.put) cs = f.add((cw = c.put), false);
    else cache = c.result;
  }

  let err = null;
  try {
    await streamZip(new Out(f), entriesFor(list, sz), utf8(list.comment), (i) => open(list.files[i], ac.signal), {
      depth: depthFor(cw ? 2 : 1),
    });
  } catch (e) {
    err = e;
  }
  if (!err) {
    try {
      await sw.commit();
    } catch (e) {
      err = e;
    }
  } else {
    sw.abort();
  }
  if (cs) {
    if (err) cw.abort();
    else cache = await finishCache(cs, cw, null);
  }
  if (err) {
    log({ save: id, status: 'failed', ms: Date.now() - start, error: message(err) });
    throw new ProtocolError(502, 'save_failed', message(err));
  }
  log({ save: id, status: 'completed', bytes: size, files: list.files.length, ms: Date.now() - start, cache });
  const reply = { id, size, sizes: sz };
  if (list.cache) reply.cache = cache;
  return json(reply, 201);
}

async function download(id, env, ctx) {
  const bytes = /^[0-9a-f]{32}$/.test(id) ? await take(env.TICKETS, id) : null;
  if (!bytes) return new Response('not found or expired\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const { list, sizes: sz, size } = JSON.parse(new TextDecoder().decode(bytes));
  const secret = secretFor(env, list.key);

  const { readable, writable } = new FixedLengthStream(size);
  const vw = writable.getWriter();
  const ac = new AbortController();
  const f = new Fanout({ onStop: (err) => ac.abort(err) });
  const visitor = f.add(vw, false);
  let cache = null;
  let cw = null;
  let cs = null;
  if (list.cache) {
    const c = openCache(list.cache, size);
    if (c.put) cs = f.add((cw = c.put), false);
    else cache = c.result;
  }

  // When the visitor leaves, the zip keeps going into the cache alone, but
  // only for as long as the Worker is allowed to keep running.
  let goneAt = null;
  let grace = null;
  f.onKill = (s) => {
    if (s !== visitor) return;
    goneAt = Date.now();
    if (cs && !cs.dead) {
      grace = setTimeout(() => {
        f.kill(cs, new Error(`the visitor left and the cache couldn't finish within ${CACHE_GRACE_MS / 1000}s`));
        cw.abort();
      }, CACHE_GRACE_MS);
    }
  };

  const run = async () => {
    const start = Date.now();
    let err = null;
    try {
      await streamZip(new Out(f), entriesFor(list, sz), utf8(list.comment), (i) => open(list.files[i], ac.signal), {
        depth: depthFor(cw ? 1 : 0),
      });
    } catch (e) {
      err = e;
    }
    clearTimeout(grace);
    // The visitor got the zip if every byte was written to it.
    const got = !err && !visitor.dead && visitor.n === size;
    if (got) vw.close().catch(() => {});
    else vw.abort(err ?? new Error('stream stopped')).catch(() => {}); // a cut-off body tells the visitor it failed
    if (cs) cache = await finishCache(cs, cw, err);

    const cb = { id, status: 'completed', bytes: visitor.n, error: null };
    if (!got) {
      if (visitor.dead) cb.status = 'cancelled';
      else Object.assign(cb, { status: 'failed', error: err ? message(err) : 'stream stopped' });
    }
    if (list.cache) cb.cache = cache;
    log({ zip: id, status: cb.status, bytes: visitor.n, size, files: list.files.length, ms: Date.now() - start, error: cb.error, cache });
    if (err && cb.status !== 'failed') log({ zip: id, error: message(err) });
    if (list.callback && secret) {
      const deadline = Math.min(Date.now() + CALLBACK_MS, goneAt === null ? Infinity : goneAt + 28 * 1000);
      const cerr = await sendCallback(list.callback, secret, cb, deadline);
      if (cerr) log({ zip: id, error: cerr.replaceAll(list.callback, withoutQuery(list.callback)) });
    }
  };
  ctx.waitUntil(run());

  return new Response(readable, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': contentDisposition(list.name),
      'Content-Length': String(size),
      Pragma: 'public',
      'Cache-Control': 'public, must-revalidate',
      'Content-Transfer-Encoding': 'binary',
      'X-Accel-Buffering': 'no',
      'X-Zipstream-Server': BUILD,
    },
  });
}

const notAllowed = (allow) => new Response(null, { status: 405, headers: { Allow: allow } });

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    const method = request.method;
    try {
      if (path === '/health') return method === 'GET' ? json({ versions: [1], build: BUILD }) : notAllowed('GET');
      if (path === '/zips') return method === 'POST' ? await create(request, env) : notAllowed('POST');
      const m = path.match(/^\/zips\/([^/]+)$/);
      // A HEAD (a download manager, a link checker) must not use up the one-time id.
      if (m) return method === 'GET' ? await download(m[1], env, ctx) : notAllowed('GET');
      return new Response('404 page not found\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    } catch (e) {
      if (e instanceof ProtocolError) return refuse(e);
      log({ error: String(e?.stack ?? e) });
      return refuse(new ProtocolError(500, 'server_error', 'internal error'));
    }
  },
};
