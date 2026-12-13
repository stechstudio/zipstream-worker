import { describe, expect, it } from 'vitest';
import { Out, layout, predictSize, streamZip } from '../src/zip.js';
import { readZip } from './helpers.js';

const enc = new TextEncoder();
const entry = (name, size, extra = {}) => ({ name: enc.encode(name), size, comment: new Uint8Array(0), dir: false, label: name, ...extra });

async function build(entries, datas, comment = '', opts) {
  const chunks = [];
  const out = new Out({ write: async (u8) => chunks.push(u8.slice()) });
  await streamZip(out, entries, enc.encode(comment), async (i) => ({ data: datas[i] }), opts);
  const u8 = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of chunks) {
    u8.set(c, p);
    p += c.length;
  }
  return u8;
}

describe('streamZip', () => {
  it('writes exactly the predicted size, and the zip reads back', async () => {
    const datas = [enc.encode('hello'), new Uint8Array(0), enc.encode('ünï'.repeat(1000))];
    const entries = [
      entry('a.txt', 5, { comment: enc.encode('first') }),
      entry('empty.txt', 0),
      entry('dir/ünï.txt', datas[2].length),
      entry('folder/', 0, { dir: true }),
    ];
    const zip = await build(entries, datas, 'zip comment');
    expect(zip.length).toBe(predictSize(entries, enc.encode('zip comment')));
    const r = readZip(zip);
    expect(r.zip64).toBe(false);
    expect(r.comment).toBe('zip comment');
    expect(r.entries.map((e) => [e.name, e.size, e.dir, e.comment])).toEqual([
      ['a.txt', 5, false, 'first'],
      ['empty.txt', 0, false, ''],
      ['dir/ünï.txt', datas[2].length, false, ''],
      ['folder/', 0, true, ''],
    ]);
    expect(new TextDecoder().decode(r.entries[2].data)).toBe('ünï'.repeat(1000));
  });

  it('switches to Zip64 at 65535 entries', async () => {
    const n = 0xffff;
    const entries = Array.from({ length: n }, (_, i) => entry(`f${i}`, 0));
    const zip = await build(entries, Array(n).fill(new Uint8Array(0)));
    expect(zip.length).toBe(predictSize(entries, new Uint8Array(0)));
    const r = readZip(zip);
    expect(r.zip64).toBe(true);
    expect(r.entries.length).toBe(n);
  });

  it('fails a file that stops sending', async () => {
    // Sends 10 of its 100 bytes, then nothing, and never closes.
    const body = new ReadableStream({ type: 'bytes', start: (c) => c.enqueue(new Uint8Array(10)) });
    const out = new Out({ write: async () => {} });
    const start = Date.now();
    await expect(streamZip(out, [entry('slow.bin', 100)], new Uint8Array(0), async () => ({ body }), { idle: 50 })).rejects.toThrow(
      'copy slow.bin: no data for 50 ms',
    );
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('plans Zip64 for an entry over 4 GiB', () => {
    const big = entry('big.bin', 5 * 2 ** 30);
    const { z64, cdOff } = layout([big]);
    expect(z64).toBe(true);
    // local header + name + Zip64 local extra + data + Zip64 descriptor
    expect(cdOff).toBe(30 + 7 + 20 + 5 * 2 ** 30 + 24);
  });

  it('fails when a source sends fewer bytes than its size', async () => {
    await expect(build([entry('a', 10)], [enc.encode('short')])).rejects.toThrow('a: got 5 bytes, expected 10');
  });

  it('names the file whose source failed to open', async () => {
    const out = new Out({ write: async () => {} });
    const open = async () => {
      throw new Error('source returned 404');
    };
    await expect(streamZip(out, [entry('gone.txt', 1)], new Uint8Array(0), open)).rejects.toThrow('open gone.txt: source returned 404');
  });

  it('passes a sink error through unchanged', async () => {
    const boom = new Error('visitor left');
    const out = new Out({
      write: async () => {
        throw boom;
      },
    });
    await expect(streamZip(out, [entry('a', 1)], new Uint8Array(0), async () => ({ data: enc.encode('x') }))).rejects.toBe(boom);
  });
});
