import { beforeEach, describe, expect, it } from 'vitest';
import { BUILD } from '../src/index.js';
import { sign, utf8 } from '../src/protocol.js';
import { SECRET, post, putFile, readZip, reset, state, up, waitFor, worker } from './helpers.js';

const enc = new TextEncoder();
const bytes = (s) => enc.encode(s);
const b64 = (s) => Buffer.from(s, 'base64');
const fromB64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

const list = (extra = {}) => ({ v: 1, key: 'test', callback: `${up()}/cb`, ...extra });
const src = (name) => `${up()}/src/${name}`;

async function created(l) {
  const res = await post(l);
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body;
}

// callback waits for download id's callback. A download from an earlier test
// can call back late, after the reset, so match on the id.
async function callback(id) {
  const cb = await waitFor(async () => (await state()).callbacks.find((c) => JSON.parse(c.body).id === id));
  expect(cb, `no callback arrived for ${id}`).toBeTruthy();
  const ts = cb.headers['x-zipstream-timestamp'];
  expect(cb.headers['x-zipstream-signature']).toBe(await sign(SECRET, Number(ts), utf8(cb.body)));
  expect(cb.headers['content-type']).toBe('application/json');
  return JSON.parse(cb.body);
}

beforeEach(reset);

describe('health', () => {
  it('reports the protocol versions and build', async () => {
    const res = await worker('/health');
    expect(await res.json()).toEqual({ versions: [1], build: BUILD });
    expect(BUILD).toMatch(/^worker-\d+\.\d+\.\d+$/);
  });
});

describe('POST /zips', () => {
  it('refuses an unknown key', async () => {
    const res = await post(list({ key: 'nobody', files: [] }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unknown_key', message: 'no app with key "nobody"' });
  });

  it('takes an app set up with its own secret', async () => {
    const res = await post(list({ key: 'own', files: [] }), { secret: 'own-secret' });
    expect(res.status, await res.clone().text()).toBe(201);
  });

  it('refuses a bad signature', async () => {
    const res = await post(list({ files: [] }), { sig: 'ff' });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('bad_signature');
  });

  it('refuses an expired timestamp', async () => {
    const res = await post(list({ files: [] }), { ts: Math.floor(Date.now() / 1000) - 1000 });
    expect((await res.json()).error).toBe('expired');
  });

  it('refuses a list over 32 MiB before reading it', async () => {
    const res = await worker('/zips', { method: 'POST', body: 'x', headers: { 'Content-Length': String((32 << 20) + 1) } });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too_large', message: 'list over 32 MiB' });
  });

  it('refuses a zip too big to finish within the CPU limit', async () => {
    const res = await post(list({ files: [{ name: 'big.bin', url: src('nowhere'), size: 101e9 }] }));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error).toBe('too_large');
    expect(body.message).toMatch(/^zip is \d+ bytes in 1 files; a Cloudflare Worker can't build it within its CPU limit$/);
  });

  it('takes a zip just under the CPU limit', async () => {
    await created(list({ files: [{ name: 'big.bin', url: src('nowhere'), size: 99e9 }] }));
  });

  it('counts each file toward the CPU limit', async () => {
    const files = Array.from({ length: 20000 }, (_, i) => ({ name: `f${i}`, url: src('nowhere'), size: 4e6 }));
    const res = await post(list({ files }));
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe('too_large');
  });

  it('says up front when it will skip the cache', async () => {
    const r = await created(list({ files: [{ name: 'big.bin', url: src('nowhere'), size: 101 * 1024 * 1024 }], cache: { url: `${up()}/put/c.zip` } }));
    expect(r.cache).toEqual({ status: 'failed', error: expect.stringMatching(/can upload at most 104857600$/) });
  });

  it('leaves cache out of the reply when it fits', async () => {
    const r = await created(list({ files: [{ name: 'small.bin', url: src('nowhere'), size: 5 }], cache: { url: `${up()}/put/c.zip` } }));
    expect(r.cache).toBeUndefined();
  });

  it('refuses local paths', async () => {
    for (const l of [
      list({ files: [{ name: 'a', path: '/etc/passwd' }] }),
      list({ files: [], cache: { path: '/tmp/c.zip' } }),
      list({ files: [], save: { path: '/tmp/s.zip' } }),
    ]) {
      const res = await post(l);
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: 'bad_path', message: "this server is in service mode and can't read or write local files" });
    }
  });

  it('looks up missing sizes, an empty object included', async () => {
    await putFile('/src/a.txt', bytes('hello'));
    await putFile('/src/empty.txt', new Uint8Array(0));
    const r = await created(
      list({
        files: [
          { name: 'a.txt', url: src('a.txt') },
          { name: 'empty.txt', url: src('empty.txt') },
          { name: 'known.txt', url: src('nowhere'), size: 7 },
          { name: 'inline.txt', data: btoa('hi') },
        ],
      }),
    );
    expect(r.sizes).toEqual([5, 0, 7, 2]);
    expect(r.id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('says which file has no size', async () => {
    const res = await post(list({ files: [{ name: 'gone.txt', url: src('gone') }] }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'size_unknown', message: 'gone.txt: size lookup returned 404' });
  });
});

describe('GET /zips/{id}', () => {
  it('streams the zip once, then reports how it went', async () => {
    await putFile('/src/a.txt', bytes('hello'));
    await putFile('/src/b.bin', new Uint8Array(3 << 20).fill(7));
    const r = await created(
      list({
        name: 'Fünf.zip',
        comment: 'hi',
        files: [
          { name: 'a.txt', url: src('a.txt'), comment: 'first' },
          { name: 'big/b.bin', url: src('b.bin') },
          { name: 'inline.txt', data: btoa('inline') },
        ],
        directories: ['empty'],
      }),
    );

    const res = await worker(`/zips/${r.id}`);
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      'content-type': 'application/zip',
      'content-disposition': "attachment; filename*=UTF-8''F%C3%BCnf.zip",
      'content-length': String(r.size),
      'x-zipstream-server': BUILD,
      'cache-control': 'public, must-revalidate',
    });
    const zip = new Uint8Array(await res.arrayBuffer());
    expect(zip.length).toBe(r.size);
    const z = readZip(zip);
    expect(z.comment).toBe('hi');
    expect(z.entries.map((e) => [e.name, e.size])).toEqual([
      ['a.txt', 5],
      ['big/b.bin', 3 << 20],
      ['inline.txt', 6],
      ['empty/', 0],
    ]);

    expect(await callback(r.id)).toEqual({ id: r.id, status: 'completed', bytes: r.size, error: null });
    const again = await worker(`/zips/${r.id}`);
    expect(again.status).toBe(404);
    expect(await again.text()).toBe('not found or expired\n');
  });

  it("doesn't use up the id on a HEAD", async () => {
    const r = await created(list({ files: [{ name: 'a', data: btoa('a') }] }));
    const head = await worker(`/zips/${r.id}`, { method: 'HEAD' });
    expect(head.status).toBe(405);
    expect(head.headers.get('allow')).toBe('GET');
    const get = await worker(`/zips/${r.id}`);
    expect(get.status).toBe(200);
    await get.arrayBuffer();
  });

  it('cuts the download short and reports a source that fails', async () => {
    const r = await created(list({ files: [{ name: 'gone.txt', url: src('status/404'), size: 10 }] }));
    const res = await worker(`/zips/${r.id}`);
    await expect(res.arrayBuffer()).rejects.toThrow();
    expect(await callback(r.id)).toMatchObject({ status: 'failed', error: 'open gone.txt: source returned 404' });
  });

  it('reports a visitor who leaves as cancelled', async () => {
    await putFile('/src/big.bin', new Uint8Array(8 << 20).fill(1));
    const r = await created(list({ files: [{ name: 'big.bin', url: src('big.bin') }] }));
    const reader = (await worker(`/zips/${r.id}`)).body.getReader();
    await reader.read();
    await reader.cancel();
    const cb = await callback(r.id);
    expect(cb).toMatchObject({ status: 'cancelled', error: null });
    expect(cb.bytes).toBeGreaterThan(0);
    expect(cb.bytes).toBeLessThan(r.size);
  });

  it('finishes the cache after the visitor leaves', async () => {
    await putFile('/src/big.bin', new Uint8Array(8 << 20).fill(1));
    const r = await created(list({ files: [{ name: 'big.bin', url: src('big.bin') }], cache: { url: `${up()}/put/cache.zip` } }));
    const reader = (await worker(`/zips/${r.id}`)).body.getReader();
    await reader.read();
    await reader.cancel();
    const cb = await callback(r.id);
    expect(cb).toMatchObject({ status: 'cancelled', cache: { status: 'completed', error: null } });
    const cached = fromB64((await state()).puts['/put/cache.zip'].body);
    expect(cached.length).toBe(r.size);
    expect(readZip(cached).entries[0].size).toBe(8 << 20);
  });

  it('copies the zip to the cache as it streams', async () => {
    await putFile('/src/a.txt', bytes('hello'));
    const r = await created(
      list({
        files: [{ name: 'a.txt', url: src('a.txt') }],
        cache: { url: `${up()}/put/cache.zip?X-Amz-Signature=secret`, headers: { 'Content-Type': 'application/zip', 'x-amz-acl': 'private' } },
      }),
    );
    const zip = new Uint8Array(await (await worker(`/zips/${r.id}`)).arrayBuffer());
    expect(await callback(r.id)).toEqual({ id: r.id, status: 'completed', bytes: r.size, error: null, cache: { status: 'completed', error: null } });
    const put = (await state()).puts['/put/cache.zip'];
    expect(put.method).toBe('PUT');
    expect(put.length).toBe(String(r.size));
    expect(put.chunked).toBeNull();
    expect(put.headers['content-type']).toBe('application/zip');
    expect(put.headers['x-amz-acl']).toBe('private');
    expect(fromB64(put.body)).toEqual(zip);
  });

  it('still serves the visitor when the cache is too small', async () => {
    const r = await created(list({ files: [{ name: 'a', data: btoa('abc') }], cache: { url: `${up()}/put/c.zip`, max_size: 10 } }));
    const res = await worker(`/zips/${r.id}`);
    readZip(new Uint8Array(await res.arrayBuffer()));
    expect((await callback(r.id)).cache).toEqual({ status: 'failed', error: `zip is ${r.size} bytes; the target allows 10` });
  });

  it("skips a cache over Cloudflare's 100 MiB upload limit", async () => {
    await putFile('/src/big.bin', new Uint8Array(100 << 20));
    const r = await created(list({ files: [{ name: 'big.bin', url: src('big.bin') }], cache: { url: `${up()}/put/c.zip` } }));
    const res = await worker(`/zips/${r.id}`);
    expect((await res.arrayBuffer()).byteLength).toBe(r.size);
    const cb = await callback(r.id);
    expect(cb.status).toBe('completed');
    expect(cb.cache).toEqual({ status: 'failed', error: `zip is ${r.size} bytes; a Cloudflare Worker can upload at most 104857600` });
    expect((await state()).puts['/put/c.zip']).toBeUndefined();
  });

  it('still serves the visitor when the cache upload is refused', async () => {
    const r = await created(list({ files: [{ name: 'a', data: btoa('abc') }], cache: { url: `${up()}/put/denied.zip?X-Amz-Signature=secret` } }));
    const res = await worker(`/zips/${r.id}`);
    readZip(new Uint8Array(await res.arrayBuffer()));
    const cb = await callback(r.id);
    expect(cb.status).toBe('completed');
    expect(cb.cache).toEqual({ status: 'failed', error: `upload to ${up()}/put/denied.zip returned 403 Forbidden (AccessDenied)` });
  });
});

describe('save', () => {
  it('writes the zip to the target and replies once it is there', async () => {
    await putFile('/src/a.txt', bytes('hello'));
    const res = await post(
      list({
        files: [{ name: 'a.txt', url: src('a.txt') }],
        save: { url: `${up()}/put/save.zip?X-Amz-Signature=secret`, headers: { 'Content-Type': 'application/zip' }, max_size: 1 << 20 },
        cache: { url: `${up()}/put/cache.zip` },
      }),
    );
    const r = await res.json();
    expect(res.status, JSON.stringify(r)).toBe(201);
    expect(r).toMatchObject({ sizes: [5], cache: { status: 'completed', error: null } });
    const { puts } = await state();
    const saved = fromB64(puts['/put/save.zip'].body);
    expect(saved.length).toBe(r.size);
    expect(puts['/put/save.zip'].length).toBe(String(r.size));
    expect(readZip(saved).entries.map((e) => e.name)).toEqual(['a.txt']);
    expect(fromB64(puts['/put/cache.zip'].body)).toEqual(saved);
  });

  it('refuses a zip bigger than the target allows', async () => {
    const res = await post(list({ files: [{ name: 'a', data: btoa('abc') }], save: { url: `${up()}/put/s.zip`, max_size: 10 } }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'target_too_large', size: 119, message: 'zip is 119 bytes; the target allows 10' });
  });

  it("refuses a zip over Cloudflare's 100 MiB upload limit before writing anything", async () => {
    const res = await post(list({ files: [{ name: 'big.bin', url: src('big.bin'), size: 100 << 20 }], save: { url: `${up()}/put/s.zip` } }));
    expect(res.status).toBe(422);
    const r = await res.json();
    expect(r.error).toBe('target_too_large');
    expect(r.message).toMatch(/^zip is \d+ bytes; a Cloudflare Worker can upload at most 104857600$/);
    expect(r.size).toBeGreaterThan(100 << 20);
    expect((await state()).puts['/put/s.zip']).toBeUndefined();
  });

  it('reports a refused upload without its signature', async () => {
    const res = await post(list({ files: [{ name: 'a', data: btoa('abc') }], save: { url: `${up()}/put/denied.zip?X-Amz-Signature=secret` } }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'save_failed', message: `upload to ${up()}/put/denied.zip returned 403 Forbidden (AccessDenied)` });
  });

  it('fails the save when a source fails', async () => {
    const res = await post(list({ files: [{ name: 'gone.txt', url: src('status/404'), size: 3 }], save: { url: `${up()}/put/s.zip` } }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'save_failed', message: 'open gone.txt: source returned 404' });
    expect((await state()).puts['/put/s.zip']).toBeUndefined();
  });
});
