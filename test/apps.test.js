import { describe, expect, it } from 'vitest';
import { secretFor } from '../src/apps.js';
import { ProtocolError } from '../src/protocol.js';

const noApps = (env) => {
  try {
    secretFor(env, 'any');
  } catch (e) {
    return e instanceof ProtocolError && e.status === 500 && e.code === 'server_error';
  }
  return false;
};

describe('secretFor', () => {
  it('reads one secret per app', () => {
    const env = { ZIPSTREAM_APP_cloud: 'one', ZIPSTREAM_APP_e2e: 'two' };
    expect(secretFor(env, 'cloud')).toBe('one');
    expect(secretFor(env, 'e2e')).toBe('two');
    expect(secretFor(env, 'nobody')).toBeUndefined();
  });

  it('still reads ZIPSTREAM_APPS', () => {
    expect(secretFor({ ZIPSTREAM_APPS: '{"old":"s"}' }, 'old')).toBe('s');
  });

  it('reads both forms, and the per-app secret wins', () => {
    const env = { ZIPSTREAM_APPS: '{"a":"json","b":"json"}', ZIPSTREAM_APP_b: 'own' };
    expect(secretFor(env, 'a')).toBe('json');
    expect(secretFor(env, 'b')).toBe('own');
  });

  it('ignores other bindings, empty secrets and inherited names', () => {
    const env = { ZIPSTREAM_APP_x: 'x', ZIPSTREAM_APP_empty: '', ZIPSTREAM_APP_: 'nokey', TICKETS: {}, OTHER: 'o' };
    expect(secretFor(env, 'empty')).toBeUndefined();
    expect(secretFor(env, '')).toBeUndefined();
    expect(secretFor(env, 'TICKETS')).toBeUndefined();
    expect(secretFor(env, 'constructor')).toBeUndefined();
    expect(secretFor(env, '__proto__')).toBeUndefined();
  });

  it('fails loudly with no apps set up', () => {
    expect(noApps({})).toBe(true);
    expect(noApps({ ZIPSTREAM_APP_x: '' })).toBe(true);
  });

  it('fails loudly on a bad ZIPSTREAM_APPS, even with per-app secrets', () => {
    expect(noApps({ ZIPSTREAM_APPS: 'nope', ZIPSTREAM_APP_x: 'x' })).toBe(true);
    expect(noApps({ ZIPSTREAM_APPS: '["a"]' })).toBe(true);
    expect(noApps({ ZIPSTREAM_APPS: '{"a":""}' })).toBe(true);
  });
});
