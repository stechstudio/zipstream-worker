import { describe, expect, it } from 'vitest';
import { ProtocolError, contentDisposition, decode, sign, tooLarge, utf8, verify } from '../src/protocol.js';

const list = (extra = {}) => ({ v: 1, key: 'k', files: [{ name: 'a.txt', url: 'https://s3.test/a' }], ...extra });
const refused = (raw) => {
  try {
    decode(typeof raw === 'string' ? raw : JSON.stringify(raw));
  } catch (e) {
    expect(e).toBeInstanceOf(ProtocolError);
    return { status: e.status, code: e.code, message: e.message };
  }
  throw new Error('decode accepted the list');
};

describe('decode', () => {
  it('normalizes a list', () => {
    const l = decode(
      JSON.stringify(
        list({
          directories: ['empty', 'kept/'],
          cache: { url: 'https://s3.test/c.zip?sig=1', headers: { 'Content-Type': 'application/zip' }, max_size: 10 },
        }),
      ),
    );
    expect(l.name).toBe('download.zip');
    expect(l.directories).toEqual(['empty/', 'kept/']);
    expect(l.files[0]).toMatchObject({ name: 'a.txt', size: null, url: 'https://s3.test/a' });
    expect(l.cache).toEqual({ path: '', url: 'https://s3.test/c.zip?sig=1', headers: { 'Content-Type': 'application/zip' }, maxSize: 10 });
  });

  it('keeps inline data as sent and counts its bytes', () => {
    const l = decode(JSON.stringify(list({ files: [{ name: 'd', data: 'aGVsbG8=' }, { name: 'e', data: '' }] })));
    expect(l.files.map((f) => [f.data, f.dataLength])).toEqual([
      ['aGVsbG8=', 5],
      ['', 0],
    ]);
  });

  it.each([
    ['not json', '{', 'invalid'],
    ['no version', { key: 'k' }, 'unsupported_version'],
    ['version 2', list({ v: 2 }), 'unsupported_version'],
    ['a string version', list({ v: '1' }), 'invalid'],
    ['an unknown field', list({ extra: 1 }), 'unknown_field'],
    ['an unknown file field', list({ files: [{ name: 'a', url: 'https://x/a', mode: 1 }] }), 'unknown_field'],
    ['an unknown target field', list({ save: { url: 'https://x/z', acl: 'x' } }), 'unknown_field'],
    ['no key', list({ key: '' }), 'invalid'],
    ['a file with no name', list({ files: [{ url: 'https://x/a' }] }), 'invalid'],
    ['a file with two sources', list({ files: [{ name: 'a', url: 'https://x/a', data: '' }] }), 'invalid'],
    ['a file with no source', list({ files: [{ name: 'a' }] }), 'invalid'],
    ['a negative size', list({ files: [{ name: 'a', url: 'https://x/a', size: -1 }] }), 'invalid'],
    ['a fractional size', list({ files: [{ name: 'a', url: 'https://x/a', size: 1.5 }] }), 'invalid'],
    ['a repeated name', list({ files: [{ name: 'a', url: 'https://x/a' }, { name: 'a', url: 'https://x/b' }] }), 'duplicate_name'],
    ['a directory named like a file', list({ files: [{ name: 'd/', url: 'https://x/a' }], directories: ['d'] }), 'duplicate_name'],
    ['the root directory', list({ directories: ['/'] }), 'invalid'],
    ['bad base64', list({ files: [{ name: 'a', data: 'abc' }] }), 'invalid'],
    ['over 1 MiB of inline data', list({ files: [{ name: 'a', data: btoa('x'.repeat((1 << 20) + 1)) }] }), 'too_large'],
    ['a target with path and url', list({ save: { path: '/a.zip', url: 'https://x/a' } }), 'invalid'],
    ['a target with neither', list({ cache: { headers: {} } }), 'invalid'],
    ['a relative target path', list({ save: { path: 'a.zip' } }), 'invalid'],
    ['a non-http target', list({ save: { url: 'ftp://x/a.zip' } }), 'invalid'],
    ['a target url with no host', list({ save: { url: 'https:///a.zip' } }), 'invalid'],
    ['a negative max_size', list({ save: { url: 'https://x/a.zip', max_size: -1 } }), 'invalid'],
    ['a non-string header', list({ save: { url: 'https://x/a.zip', headers: { 'Content-Length': 5 } } }), 'invalid'],
    ['a long comment', list({ comment: 'x'.repeat(0x10000) }), 'invalid'],
  ])('refuses %s', (_, raw, code) => {
    expect(refused(raw)).toMatchObject({ status: 422, code });
  });

  it('names the unknown field like Go does', () => {
    expect(refused(list({ extra: 1 })).message).toBe('json: unknown field "extra"');
  });
});

describe('verify', () => {
  const body = utf8('{"v":1}');
  const now = 1_700_000_000;

  it('accepts a good signature', async () => {
    await expect(verify('s', String(now), await sign('s', now, body), body, now)).resolves.toBeUndefined();
  });

  it('signs ts.body with HMAC-SHA256 in hex', async () => {
    // printf '1700000000.{"v":1}' | openssl dgst -sha256 -hmac s
    expect(await sign('s', now, body)).toBe('6874f30487b873597821781261c366139f644140439389abcd3a73b22577d86e');
  });

  it.each([
    ['a wrong signature', String(now), 'ff', 'bad_signature'],
    ['an old timestamp', String(now - 301), null, 'expired'],
    ['a future timestamp', String(now + 301), null, 'expired'],
    ['a malformed timestamp', '17e8', null, 'expired'],
    ['no timestamp', null, null, 'expired'],
  ])('refuses %s', async (_, ts, sig, code) => {
    const good = await sign('s', Number(ts), body);
    await expect(verify('s', ts, sig ?? good, body, now)).rejects.toMatchObject({ status: 401, code });
  });
});

describe('contentDisposition', () => {
  it('encodes like laravel-zipstream', () => {
    expect(contentDisposition(' Fünf "x";\\y.zip\n')).toBe("attachment; filename*=UTF-8''F%C3%BCnf%20xy.zip");
    expect(contentDisposition('a-b_c.d~e.zip')).toBe("attachment; filename*=UTF-8''a-b_c.d~e.zip");
  });
});

describe('tooLarge', () => {
  it('says why a zip does not fit', () => {
    expect(tooLarge({ maxSize: 10 }, 11)).toBe('zip is 11 bytes; the target allows 10');
    expect(tooLarge({ maxSize: 10 }, 10)).toBeNull();
    expect(tooLarge({ maxSize: null }, 1e12)).toBeNull();
  });
});
