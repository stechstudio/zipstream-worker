// A local stand-in for S3 and the app: serves source files, takes PUTs and
// records callbacks. Runs in Node; the Worker under test reaches it over HTTP.
import http from 'node:http';

export default async function ({ provide }) {
  const files = new Map(); // path -> Buffer
  const puts = new Map(); // path -> { status, body, headers }
  const callbacks = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    try {
      for await (const c of req) chunks.push(c);
    } catch {
      return; // the Worker cut the request short, as it does to an aborted upload
    }
    const body = Buffer.concat(chunks);
    const p = url.pathname;

    if (p === '/_reset') {
      files.clear();
      puts.clear();
      callbacks.length = 0;
      return res.end('ok');
    }
    if (p === '/_file' && req.method === 'POST') {
      files.set(url.searchParams.get('path'), body);
      return res.end('ok');
    }
    if (p === '/_state') {
      res.setHeader('Content-Type', 'application/json');
      const out = { callbacks, puts: {} };
      for (const [k, v] of puts) out.puts[k] = { ...v, body: v.body.toString('base64') };
      return res.end(JSON.stringify(out));
    }
    if (p.startsWith('/cb')) {
      callbacks.push({ headers: req.headers, body: body.toString() });
      res.statusCode = p === '/cb/fail' ? 500 : 200;
      return res.end('{}');
    }
    if (p.startsWith('/put/')) {
      if (p.startsWith('/put/denied')) {
        res.statusCode = 403;
        return res.end('<Error><Code>AccessDenied</Code><Message>no</Message><StringToSign>secret</StringToSign></Error>');
      }
      puts.set(p, { method: req.method, headers: req.headers, body, length: req.headers['content-length'] ?? null, chunked: req.headers['transfer-encoding'] ?? null });
      return res.end();
    }
    if (p.startsWith('/src/')) {
      if (p === '/src/hello') return res.end('hello'); // always there, whatever another test resets
      if (p === '/src/hang') {
        // Never answers, like a source that stalls before its headers.
        setTimeout(() => res.destroy(), 3000);
        return;
      }
      if (p.startsWith('/src/status/')) {
        res.statusCode = Number(p.split('/')[3]);
        return res.end('nope');
      }
      const f = files.get(p);
      if (!f) {
        res.statusCode = 404;
        return res.end('<Error><Code>NoSuchKey</Code></Error>');
      }
      const range = req.headers.range;
      if (range === 'bytes=0-0') {
        if (f.length === 0) {
          res.statusCode = 416; // like R2: no Content-Range
          return res.end();
        }
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes 0-0/${f.length}`);
        return res.end(f.subarray(0, 1));
      }
      res.setHeader('Content-Length', f.length);
      return res.end(f);
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  provide('upstream', `http://127.0.0.1:${server.address().port}`);
  return () => new Promise((r) => server.close(r));
}
