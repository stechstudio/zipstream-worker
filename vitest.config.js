import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: { bindings: { ZIPSTREAM_APPS: JSON.stringify({ test: 'test-secret' }), ZIPSTREAM_APP_own: 'own-secret' } },
    }),
  ],
  test: { globalSetup: ['./test/upstream.js'] },
});
