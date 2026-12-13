// A ticket holds one list until its visitor takes it, once. Each ticket is
// its own Durable Object, named by the zip id.
import { DurableObject } from 'cloudflare:workers';
import { Buffer } from 'node:buffer';

const ROW = 1 << 20; // SQLite rows max out at 2 MB
const CALL = 16 << 20; // RPC payloads max out at 32 MiB

export class Tickets extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS chunks (i INTEGER PRIMARY KEY, data BLOB)');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS ready (n INTEGER)');
  }

  // append stores the next piece of the list.
  async append(piece, ttlMs) {
    const sql = this.ctx.storage.sql;
    let i = sql.exec('SELECT COALESCE(MAX(i) + 1, 0) AS i FROM chunks').one().i;
    if (i === 0) await this.ctx.storage.setAlarm(Date.now() + ttlMs);
    for (let off = 0; off < piece.length; off += ROW, i++) {
      sql.exec('INSERT INTO chunks (i, data) VALUES (?, ?)', i, piece.slice(off, off + ROW).buffer);
    }
  }

  // seal makes the stored list takeable.
  async seal() {
    this.ctx.storage.sql.exec('INSERT INTO ready (n) VALUES (1)');
  }

  // claim takes the ticket. Only the first claim gets true: the read and the
  // delete run in one synchronous turn.
  async claim() {
    const sql = this.ctx.storage.sql;
    const ok = sql.exec('SELECT n FROM ready').toArray().length > 0;
    sql.exec('DELETE FROM ready');
    return ok;
  }

  // read returns stored bytes from row `from` on, up to one call's worth, and
  // the row to read next, or null when done.
  async read(from) {
    const out = [];
    let n = 0;
    let i = from;
    for (const r of this.ctx.storage.sql.exec('SELECT i, data FROM chunks WHERE i >= ? ORDER BY i', from)) {
      if (n + r.data.byteLength > CALL && out.length) break;
      out.push(new Uint8Array(r.data));
      n += r.data.byteLength;
      i = r.i + 1;
    }
    const more = this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM chunks WHERE i >= ?', i).one().c > 0;
    return { bytes: Buffer.concat(out), next: more ? i : null };
  }

  async drop() {
    this.ctx.storage.sql.exec('DELETE FROM chunks');
    this.ctx.storage.sql.exec('DELETE FROM ready');
    await this.ctx.storage.deleteAlarm();
  }

  async alarm() {
    await this.drop();
  }
}

// keep stores bytes under id for ttlMs.
export async function keep(ns, id, bytes, ttlMs) {
  const stub = ns.get(ns.idFromName(id));
  for (let off = 0; off < bytes.length; off += CALL) await stub.append(bytes.slice(off, off + CALL), ttlMs);
  await stub.seal();
}

// take returns the bytes kept under id and forgets them, or null if there are
// none or someone took them first.
export async function take(ns, id) {
  const stub = ns.get(ns.idFromName(id));
  if (!(await stub.claim())) return null;
  const parts = [];
  for (let next = 0; next !== null; ) {
    const r = await stub.read(next);
    parts.push(r.bytes);
    next = r.next;
  }
  await stub.drop();
  return Buffer.concat(parts);
}
