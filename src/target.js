// A PUT target: the zip is streamed to a presigned URL with exactly the
// target's headers and a Content-Length, so it appears only once complete.
import { Buffer } from 'node:buffer';

const S3_CODE = /<Code>([A-Za-z]+)<\/Code>/;
const message = (e) => String(e?.message ?? e);

// A presigned URL's query holds its signature: keep it out of logs and callbacks.
export function withoutQuery(url) {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  return u.toString();
}

async function head(res, limit) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  try {
    while (n < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      n += value.length;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks)).slice(0, limit);
}

async function send(t, body, where) {
  let res;
  try {
    res = await fetch(t.url, { method: 'PUT', body, headers: t.headers });
  } catch (e) {
    throw new Error(`upload to ${where}: ${message(e).replaceAll(t.url, where)}`);
  }
  const text = await head(res, 64 << 10).catch(() => '');
  if (res.status < 200 || res.status > 299) {
    // S3 explains itself in an XML <Code>. The rest of its reply can echo the
    // signed request, so only the code is kept.
    const status = res.statusText ? `${res.status} ${res.statusText}` : String(res.status);
    const m = text.match(S3_CODE);
    throw new Error(`upload to ${where} returned ${status}${m ? ` (${m[1]})` : ''}`);
  }
}

export class Put {
  constructor(t, size) {
    const { readable, writable } = new FixedLengthStream(size);
    this.writer = writable.getWriter();
    this.done = send(t, readable, withoutQuery(t.url));
    this.done.catch(() => {});
    // Rejects as soon as the upload ends, so a write never waits on an upload that's over.
    this.over = this.done.then(() => {
      throw new Error('upload already finished');
    });
    this.over.catch(() => {});
  }

  async write(u8) {
    try {
      await Promise.race([this.writer.write(u8), this.over]);
    } catch (e) {
      // The upload's own error says why the stream failed.
      throw await this.done.then(
        () => e,
        (err) => err,
      );
    }
  }

  // commit ends the body and waits for the target to accept it.
  async commit() {
    this.writer.close().catch(() => {});
    await this.done;
  }

  // abort cuts the body short, so the target never stores a partial zip.
  abort() {
    this.writer.abort(new Error('upload aborted')).catch(() => {});
  }
}
