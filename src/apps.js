// Each app signs with its own secret. Set one per app as a Worker secret named
// ZIPSTREAM_APP_<key>. The older ZIPSTREAM_APPS, a JSON object of key to
// secret, still works; a per-app secret wins when both name the same key.
import { ProtocolError } from './protocol.js';

export const PREFIX = 'ZIPSTREAM_APP_';

const log = (error) => console.log(JSON.stringify({ error }));
const unset = () => new ProtocolError(500, 'server_error', 'this server has no apps set up');

function apps(env) {
  const out = new Map();
  if (env.ZIPSTREAM_APPS !== undefined) {
    let parsed = null;
    try {
      parsed = JSON.parse(env.ZIPSTREAM_APPS);
    } catch {}
    const ok =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.values(parsed).every((s) => typeof s === 'string' && s !== '');
    if (!ok) {
      log('ZIPSTREAM_APPS must be a JSON object of app key to secret');
      throw unset();
    }
    for (const [k, v] of Object.entries(parsed)) out.set(k, v);
  }
  for (const [name, v] of Object.entries(env)) {
    if (name.length > PREFIX.length && name.startsWith(PREFIX) && typeof v === 'string' && v !== '') out.set(name.slice(PREFIX.length), v);
  }
  if (!out.size) {
    log(`no apps: set a secret named ${PREFIX}<key> for each app`);
    throw unset();
  }
  return out;
}

// secretFor returns the secret for app key, or undefined if there's no such app.
export function secretFor(env, key) {
  return apps(env).get(key);
}
