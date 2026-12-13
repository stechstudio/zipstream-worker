// Hand-off protocol v1, ported from zipstream-server internal/protocol.
import { Buffer } from 'node:buffer';

export const VERSION = 1;
export const MAX_DATA = 1 << 20;
const MAX_FIELD = 0xffff;
const MAX_SKEW = 300;

export class ProtocolError extends Error {
  // extra holds fields added to the reply, such as the zip's size on target_too_large.
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const invalid = (code, message) => new ProtocolError(422, code, message);
const enc = new TextEncoder();
export const utf8 = (s) => enc.encode(s);

export function refuse(e) {
  return Response.json({ error: e.code, message: e.message, ...e.extra }, { status: e.status });
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sign(secret, ts, body) {
  const key = await crypto.subtle.importKey('raw', utf8(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const prefix = utf8(`${ts}.`);
  const msg = new Uint8Array(prefix.length + body.length);
  msg.set(prefix);
  msg.set(body, prefix.length);
  return hex(await crypto.subtle.sign('HMAC', key, msg));
}

export async function verify(secret, tsHeader, sig, body, now = Date.now() / 1000) {
  if (!/^[+-]?\d+$/.test(tsHeader || '')) throw new ProtocolError(401, 'expired', 'missing or bad timestamp');
  const ts = Number(tsHeader);
  if (Math.abs(now - ts) > MAX_SKEW) throw new ProtocolError(401, 'expired', 'timestamp outside the allowed window');
  const want = utf8(await sign(secret, ts, body));
  const got = utf8(sig || '');
  if (want.length !== got.length || !crypto.subtle.timingSafeEqual(want, got)) {
    throw new ProtocolError(401, 'bad_signature', 'signature does not match');
  }
}

export function keyOf(text) {
  try {
    const v = JSON.parse(text);
    return typeof v?.key === 'string' ? v.key : '';
  } catch {
    return '';
  }
}

const LIST_FIELDS = new Set(['v', 'key', 'name', 'comment', 'files', 'directories', 'callback', 'cache', 'save']);
const FILE_FIELDS = new Set(['name', 'size', 'url', 'path', 'data', 'comment']);
const TARGET_FIELDS = new Set(['path', 'url', 'headers', 'max_size']);

function fields(obj, allowed, where) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw invalid('invalid', `bad json: ${where} is not an object`);
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) throw invalid('unknown_field', `json: unknown field "${k}"`);
  }
}

function str(v, where) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw invalid('invalid', `bad json: ${where} must be a string`);
  return v;
}

function int(v, where) {
  if (v === undefined || v === null) return null;
  if (!Number.isSafeInteger(v)) throw invalid('invalid', `bad json: ${where} must be an integer`);
  return v;
}

function base64(v, where) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) {
    throw invalid('invalid', `bad json: ${where} is not base64`);
  }
  return new Uint8Array(Buffer.from(v, 'base64'));
}

function headers(v, where) {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw invalid('invalid', `bad json: ${where} headers must be an object`);
  for (const [k, h] of Object.entries(v)) {
    if (typeof h !== 'string') throw invalid('invalid', `bad json: ${where} header ${k} must be a string`);
  }
  return { ...v };
}

// A target is where a zip is written: exactly one of path (a local file) or
// url (a PUT sent with exactly these headers and a Content-Length).
function target(raw, name) {
  fields(raw, TARGET_FIELDS, name);
  const t = {
    path: str(raw.path, 'path'),
    url: str(raw.url, 'url'),
    headers: headers(raw.headers, name),
    maxSize: int(raw.max_size, 'max_size'),
  };
  if ((t.path === '') === (t.url === '')) throw invalid('invalid', `${name}: needs exactly one of path or url`);
  if (t.path !== '' && !t.path.startsWith('/')) throw invalid('invalid', `${name}: path must be absolute`);
  if (t.url !== '') {
    let u = null;
    try {
      u = new URL(t.url);
    } catch {}
    // WHATWG URLs forgive https:///x; Go's don't, so check the host is really there.
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || !/^https?:\/\/[^/?#]/i.test(t.url)) throw invalid('invalid', `${name}: url must be http or https`);
  }
  if (t.maxSize !== null && t.maxSize < 0) throw invalid('invalid', `${name}: negative max_size`);
  return t;
}

// tooLarge says why a zip of size bytes doesn't fit target t, or returns null.
export function tooLarge(t, size) {
  return t.maxSize !== null && size > t.maxSize ? `zip is ${size} bytes; the target allows ${t.maxSize}` : null;
}

// Returns the normalized list. Inline data stays base64 (as sent) so the list can be stored as JSON.
export function decode(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw invalid('invalid', `bad json: ${e.message}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('invalid', 'bad json: not an object');
  if (raw.v !== undefined && raw.v !== null && typeof raw.v !== 'number') throw invalid('invalid', 'bad json: v must be a number');
  if (raw.v !== VERSION) throw invalid('unsupported_version', `version ${raw.v ?? 0} not supported; this server speaks ${VERSION}`);
  fields(raw, LIST_FIELDS, 'list');

  const list = {
    key: str(raw.key, 'key'),
    name: str(raw.name, 'name') || 'download.zip',
    comment: str(raw.comment, 'comment'),
    callback: str(raw.callback, 'callback'),
    files: [],
    directories: [],
  };
  if (!list.key) throw invalid('invalid', 'key is required');
  if (utf8(list.comment).length > MAX_FIELD) throw invalid('invalid', 'zip comment too long');

  if (raw.files != null && !Array.isArray(raw.files)) throw invalid('invalid', 'bad json: files must be a list');
  const seen = new Set();
  let data = 0;
  (raw.files || []).forEach((f, i) => {
    fields(f, FILE_FIELDS, `file ${i}`);
    const file = {
      name: str(f.name, 'name'),
      size: int(f.size, 'size'),
      url: str(f.url, 'url'),
      path: str(f.path, 'path'),
      comment: str(f.comment, 'comment'),
    };
    const bytes = base64(f.data, 'data');
    if (!file.name) throw invalid('invalid', `file ${i} has no name`);
    if (utf8(file.name).length > MAX_FIELD || utf8(file.comment).length > MAX_FIELD) {
      throw invalid('invalid', `file ${i}: name or comment too long`);
    }
    const sources = [file.url !== '', file.path !== '', bytes !== null].filter(Boolean).length;
    if (sources !== 1) throw invalid('invalid', `${file.name}: needs exactly one of url, path or data`);
    if (file.size !== null && file.size < 0) throw invalid('invalid', `${file.name}: negative size`);
    if (seen.has(file.name)) throw invalid('duplicate_name', `${file.name} appears twice`);
    seen.add(file.name);
    if (bytes !== null) {
      file.data = f.data;
      file.dataLength = bytes.length;
      data += bytes.length;
    }
    list.files.push(file);
  });
  if (data > MAX_DATA) throw invalid('too_large', `inline data is ${data} bytes; the limit is ${MAX_DATA}`);

  for (const name of ['cache', 'save']) {
    if (raw[name] == null) continue;
    list[name] = target(raw[name], name);
  }

  if (raw.directories != null && !Array.isArray(raw.directories)) throw invalid('invalid', 'bad json: directories must be a list');
  for (const dir of raw.directories || []) {
    let d = str(dir, 'directory');
    if (!d.endsWith('/')) d += '/';
    if (d === '/' || utf8(d).length > MAX_FIELD) throw invalid('invalid', `bad directory name "${dir}"`);
    if (seen.has(d)) throw invalid('duplicate_name', `${d} appears twice`);
    seen.add(d);
    list.directories.push(d);
  }
  return list;
}

// Content-Disposition exactly as zipstream-server (and laravel-zipstream) send it.
export function contentDisposition(name) {
  let safe = name.replace(/["'\\;\n\r]/g, '');
  safe = safe.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');
  let out = '';
  for (const c of utf8(safe)) {
    const ch = String.fromCharCode(c);
    out += /[A-Za-z0-9\-_.~]/.test(ch) ? ch : '%' + c.toString(16).toUpperCase().padStart(2, '0');
  }
  return `attachment; filename*=UTF-8''${out}`;
}
