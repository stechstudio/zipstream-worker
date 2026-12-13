import { exports } from 'cloudflare:workers';
import zlib from 'node:zlib';
import { inject } from 'vitest';
import { sign, utf8 } from '../src/protocol.js';

export const SECRET = 'test-secret';
export const up = () => inject('upstream');

export async function reset() {
  await fetch(`${up()}/_reset`);
}

export async function putFile(path, bytes) {
  await fetch(`${up()}/_file?path=${encodeURIComponent(path)}`, { method: 'POST', body: bytes });
}

export async function state() {
  return (await fetch(`${up()}/_state`)).json();
}

// waitFor polls fn until it returns something truthy.
export async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
}

export const worker = (path, init) => exports.default.fetch(new Request(`https://worker.test${path}`, init));

export async function post(list, { secret = SECRET, ts = Math.floor(Date.now() / 1000), sig } = {}) {
  const body = utf8(JSON.stringify(list));
  return worker('/zips', {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/json',
      'X-Zipstream-Timestamp': String(ts),
      'X-Zipstream-Signature': sig ?? (await sign(secret, ts, body)),
    },
  });
}

const dv = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
const dec = new TextDecoder();

// readZip parses a zip the way an unzipper would, from its central directory,
// and checks every entry's CRC.
export function readZip(u8) {
  const v = dv(u8);
  let eocd = -1;
  for (let i = u8.length - 22; i >= 0; i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('no end record');
  let count = v.getUint16(eocd + 10, true);
  let cdSize = v.getUint32(eocd + 12, true);
  let cdOff = v.getUint32(eocd + 16, true);
  const comment = dec.decode(u8.subarray(eocd + 22, eocd + 22 + v.getUint16(eocd + 20, true)));
  let zip64 = false;
  if (eocd >= 20 && v.getUint32(eocd - 20, true) === 0x07064b50) {
    zip64 = true;
    const z = Number(v.getBigUint64(eocd - 20 + 8, true));
    if (v.getUint32(z, true) !== 0x06064b50) throw new Error('bad zip64 end record');
    count = Number(v.getBigUint64(z + 32, true));
    cdSize = Number(v.getBigUint64(z + 40, true));
    cdOff = Number(v.getBigUint64(z + 48, true));
  }
  const entries = [];
  let p = cdOff;
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error(`bad central header ${n}`);
    const crc = v.getUint32(p + 16, true);
    let size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extLen = v.getUint16(p + 30, true);
    const comLen = v.getUint16(p + 32, true);
    const attrs = v.getUint32(p + 38, true);
    let off = v.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
    let e = p + 46 + nameLen;
    if (extLen) {
      let q = e + 4;
      if (size === 0xffffffff) {
        size = Number(v.getBigUint64(q, true));
        q += 16;
      }
      if (off === 0xffffffff) off = Number(v.getBigUint64(q, true));
    }
    const entryComment = dec.decode(u8.subarray(e + extLen, e + extLen + comLen));
    if (v.getUint32(off, true) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    const data = u8.subarray(start, start + size);
    if ((zlib.crc32(data, 0) >>> 0) !== crc) throw new Error(`crc mismatch for ${name}`);
    entries.push({ name, size, crc, data, comment: entryComment, dir: (attrs & 0x10) !== 0 });
    p = e + extLen + comLen;
  }
  if (p !== cdOff + cdSize) throw new Error('central directory size mismatch');
  return { entries, comment, zip64 };
}
