// Adds an app to the deployed Worker, or gives it a new secret if it's there:
//   npm run add-app <key> [-- <wrangler flags, such as --env staging>]
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const [key, ...flags] = process.argv.slice(2);
if (!key || !/^[A-Za-z0-9_]+$/.test(key)) {
  console.error('usage: npm run add-app <key>\nThe key can use letters, digits and underscores.');
  process.exit(1);
}

const secret = randomBytes(32).toString('hex');
const put = spawnSync('npx', ['wrangler', 'secret', 'put', `ZIPSTREAM_APP_${key}`, ...flags], {
  input: secret,
  stdio: ['pipe', 'inherit', 'inherit'],
  env: { WRANGLER_HIDE_BANNER: 'true', ...process.env },
});
if (put.status !== 0) process.exit(put.status ?? 1);

console.log(`
Put these in the app's environment:

ZIPSTREAM_HANDOFF_DRIVER=service
ZIPSTREAM_HANDOFF_URL=<this Worker's address>
ZIPSTREAM_HANDOFF_KEY=${key}
ZIPSTREAM_HANDOFF_SECRET=${secret}

This is the only time the secret is shown. Run this again to replace it.`);
