// The callback tells the app how a download ended. Signed like a list.
import { sign, utf8 } from './protocol.js';

const message = (e) => String(e?.message ?? e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// send POSTs cb to url, three tries at most, giving up at deadline (ms since epoch).
export async function sendCallback(url, secret, cb, deadline) {
  const body = utf8(JSON.stringify(cb));
  let last = 'no attempt';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(1000 << (attempt - 1));
    const left = deadline - Date.now();
    if (left <= 0) break;
    const ts = Math.floor(Date.now() / 1000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(left),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Zipstream-Timestamp': String(ts),
          'X-Zipstream-Signature': await sign(secret, ts, body),
        },
      });
      res.body?.cancel().catch(() => {});
      if (res.ok) return null;
      last = `callback returned ${res.status}`;
    } catch (e) {
      last = message(e);
    }
  }
  return `callback to ${url} failed: ${last}`;
}
