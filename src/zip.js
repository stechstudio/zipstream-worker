// Store-only zip writer, ported from zipstream-server internal/zip/zip.go.
// Same layout, same predicted size, same Zip64 rules.
import zlib from 'node:zlib';

const U32 = 0xffffffff;
const U16 = 0xffff;
const LOCAL = 30, CENTRAL = 46, EOCD = 22, Z64_EOCD = 56, Z64_LOC = 20, Z64_LOCAL_EXT = 20;
const FLAGS = 0x0008 | 0x0800;

const big = (n) => n >= U32;
const descLen = (z64) => (z64 ? 24 : 16);

function centralExtLen(size, off) {
  let n = 0;
  if (big(size)) n += 2;
  if (big(off)) n++;
  return n ? 4 + 8 * n : 0;
}

// entries: [{ name: Uint8Array, size: number, comment: Uint8Array, dir: bool }]
function place(entries, z64) {
  const offsets = new Array(entries.length);
  let off = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    offsets[i] = off;
    off += LOCAL + e.name.length + e.size + descLen(z64) + (z64 ? Z64_LOCAL_EXT : 0);
  }
  const cdOff = off;
  let cdSize = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    cdSize += CENTRAL + e.name.length + e.comment.length + centralExtLen(e.size, offsets[i]);
  }
  return { offsets, cdOff, cdSize };
}

const needZip64End = (n, cdOff, cdSize) => n >= U16 || big(cdOff) || big(cdSize);

export function layout(entries) {
  let p = place(entries, false);
  if (needZip64End(entries.length, p.cdOff, p.cdSize)) return { ...place(entries, true), z64: true };
  return { ...p, z64: false };
}

export function predictSize(entries, comment) {
  const { cdOff, cdSize, z64 } = layout(entries);
  return cdOff + cdSize + EOCD + comment.length + (z64 ? Z64_EOCD + Z64_LOC : 0);
}

class Rec {
  constructor(len) {
    this.u8 = new Uint8Array(len);
    this.dv = new DataView(this.u8.buffer);
    this.p = 0;
  }
  u16(v) { this.dv.setUint16(this.p, v, true); this.p += 2; }
  u32(v) { this.dv.setUint32(this.p, v >>> 0, true); this.p += 4; }
  u64(v) { this.dv.setBigUint64(this.p, BigInt(v), true); this.p += 8; }
  bytes(b) { this.u8.set(b, this.p); this.p += b.length; }
}

function local(name, z64, t, d) {
  const r = new Rec(LOCAL + name.length + (z64 ? Z64_LOCAL_EXT : 0));
  r.u32(0x04034b50);
  r.u16(z64 ? 45 : 20);
  r.u16(FLAGS);
  r.u16(0);
  r.u16(t);
  r.u16(d);
  r.u32(0);
  r.u32(z64 ? U32 : 0);
  r.u32(z64 ? U32 : 0);
  r.u16(name.length);
  r.u16(z64 ? Z64_LOCAL_EXT : 0);
  r.bytes(name);
  if (z64) {
    r.u16(0x0001);
    r.u16(16);
    r.u64(0);
    r.u64(0);
  }
  return r.u8;
}

function descriptor(crc, size, z64) {
  const r = new Rec(descLen(z64));
  r.u32(0x08074b50);
  r.u32(crc);
  if (z64) {
    r.u64(size);
    r.u64(size);
  } else {
    r.u32(size);
    r.u32(size);
  }
  return r.u8;
}

function central(e, off, crc, z64, t, d) {
  const ext = centralExtLen(e.size, off);
  const r = new Rec(CENTRAL + e.name.length + ext + e.comment.length);
  r.u32(0x02014b50);
  r.u16((3 << 8) | 45);
  r.u16(z64 ? 45 : 20);
  r.u16(FLAGS);
  r.u16(0);
  r.u16(t);
  r.u16(d);
  r.u32(crc);
  r.u32(big(e.size) ? U32 : e.size);
  r.u32(big(e.size) ? U32 : e.size);
  r.u16(e.name.length);
  r.u16(ext);
  r.u16(e.comment.length);
  r.u16(0);
  r.u16(0);
  r.u32(e.dir ? ((0o40755 << 16) | 0x10) >>> 0 : (0o100644 << 16) >>> 0);
  r.u32(big(off) ? U32 : off);
  r.bytes(e.name);
  if (ext > 0) {
    r.u16(0x0001);
    r.u16(ext - 4);
    if (big(e.size)) {
      r.u64(e.size);
      r.u64(e.size);
    }
    if (big(off)) r.u64(off);
  }
  r.bytes(e.comment);
  return r.u8;
}

function end(n, cdOff, cdSize, z64, comment) {
  const r = new Rec((z64 ? Z64_EOCD + Z64_LOC : 0) + EOCD + comment.length);
  if (z64) {
    r.u32(0x06064b50);
    r.u64(Z64_EOCD - 12);
    r.u16((3 << 8) | 45);
    r.u16(45);
    r.u32(0);
    r.u32(0);
    r.u64(n);
    r.u64(n);
    r.u64(cdSize);
    r.u64(cdOff);
    r.u32(0x07064b50);
    r.u32(0);
    r.u64(cdOff + cdSize);
    r.u32(1);
  }
  r.u32(0x06054b50);
  r.u16(0);
  r.u16(0);
  r.u16(Math.min(n, U16));
  r.u16(Math.min(n, U16));
  r.u32(Math.min(cdSize, U32));
  r.u32(Math.min(cdOff, U32));
  r.u16(comment.length);
  r.bytes(comment);
  return r.u8;
}

function dosDateTime(now) {
  return [
    (now.getUTCHours() << 11) | (now.getUTCMinutes() << 5) | (now.getUTCSeconds() >> 1),
    ((now.getUTCFullYear() - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate(),
  ];
}

// Out coalesces headers and descriptors into one write and passes file data
// straight through. sink.write(u8) takes each chunk; its errors pass through.
export class Out {
  constructor(sink) {
    this.sink = sink;
    this.buf = new Uint8Array(64 * 1024);
    this.n = 0;
    this.bytes = 0;
  }
  async raw(u8) {
    await this.sink.write(u8);
    this.bytes += u8.length;
  }
  async small(u8) {
    if (this.n + u8.length > this.buf.length) await this.flush();
    if (u8.length > this.buf.length) return this.raw(u8);
    this.buf.set(u8, this.n);
    this.n += u8.length;
  }
  async flush() {
    if (!this.n) return;
    const b = this.buf.slice(0, this.n);
    this.n = 0;
    await this.raw(b);
  }
  async data(u8) {
    await this.flush();
    await this.raw(u8);
  }
}

const message = (e) => String(e?.message ?? e);

// A source that sends nothing for this long has stalled, and the zip fails.
export const IDLE_MS = 30_000;

// within rejects with msg if promise hasn't settled in ms.
export function within(promise, ms, msg) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const READ_MIN = 512 * 1024;
const READ_BUF = 1 << 20;

// Opens sources ahead of the writer, like the Go opener: up to `depth` files
// and `budget` bytes past the one being written.
class Opener {
  constructor(entries, open, depth, budget) {
    Object.assign(this, { entries, open, depth, budget });
    this.futures = new Array(entries.length);
    this.started = 0;
    this.consumed = 0;
  }
  start(j) {
    const p = this.entries[j].dir ? Promise.resolve({ empty: true }) : this.open(j);
    p.catch(() => {});
    this.futures[j] = p;
    this.started = j + 1;
  }
  get(i) {
    while (this.started <= i) this.start(this.started);
    this.consumed = i + 1;
    this.advance(i, this.entries[i].size);
    return this.futures[i];
  }
  advance(i, remaining) {
    if (this.depth <= 0) return;
    let ahead = remaining;
    for (let j = i + 1; j < this.started; j++) ahead += this.entries[j].size;
    while (this.started < this.entries.length && this.started - i <= this.depth && ahead <= this.budget) {
      this.start(this.started);
      ahead += this.entries[this.started - 1].size;
    }
  }
  closeUnused() {
    for (let j = this.consumed; j < this.started; j++) {
      this.futures[j].then((s) => s?.body?.cancel().catch(() => {}), () => {});
    }
  }
}

// open(i) resolves to { body: ReadableStream } or { data: Uint8Array } or { empty: true }.
export async function streamZip(out, entries, comment, open, { depth = 4, budget = 16 << 20, idle = IDLE_MS } = {}) {
  const op = new Opener(entries, open, depth, budget);
  const { offsets, cdOff, cdSize, z64 } = layout(entries);
  const [t, d] = dosDateTime(new Date());
  const crcs = new Array(entries.length);
  try {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      await out.small(local(e.name, z64, t, d));
      let src;
      try {
        src = await op.get(i);
      } catch (err) {
        throw new Error(`open ${e.label}: ${message(err)}`);
      }
      let crc = 0, n = 0;
      if (src.data) {
        crc = zlib.crc32(src.data, 0) >>> 0;
        n = src.data.length;
        if (n) await out.data(src.data);
      } else if (src.body) {
        const reader = src.body.getReader({ mode: 'byob' });
        try {
          for (;;) {
            let r;
            try {
              r = await within(reader.readAtLeast(READ_MIN, new Uint8Array(READ_BUF)), idle, `no data for ${idle} ms`);
            } catch (err) {
              throw new Error(`copy ${e.label}: ${message(err)}`);
            }
            const { done, value } = r;
            if (value && value.length) {
              if (n + value.length > e.size) throw new Error(`${e.label}: source sent more than ${e.size} bytes`);
              crc = zlib.crc32(value, crc) >>> 0;
              n += value.length;
              op.advance(i, e.size - n);
              // A failed write is the sink's error, passed on as it is.
              await out.data(value);
            }
            if (done) break;
          }
        } catch (err) {
          reader.cancel().catch(() => {});
          throw err;
        }
      }
      if (n !== e.size) throw new Error(`${e.label}: got ${n} bytes, expected ${e.size}`);
      crcs[i] = crc;
      await out.small(descriptor(crc, e.size, z64));
    }
    for (let i = 0; i < entries.length; i++) await out.small(central(entries[i], offsets[i], crcs[i], z64, t, d));
    await out.small(end(entries.length, cdOff, cdSize, z64, comment));
    await out.flush();
  } finally {
    op.closeUnused();
  }
}
