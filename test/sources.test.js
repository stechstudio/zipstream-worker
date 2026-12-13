import { describe, expect, it } from 'vitest';
import { open, sizes } from '../src/sources.js';
// No reset here: other test files share the stand-in server and run alongside.
import { up } from './helpers.js';

describe('open', () => {
  it('gives up on a source that never answers', async () => {
    const start = Date.now();
    await expect(open({ name: 'hang.bin', url: `${up()}/src/hang` }, undefined, { headerMs: 50 })).rejects.toThrow('no answer in 50 ms');
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('leaves the body alone once the headers are in', async () => {
    const src = await open({ name: 'hello.txt', url: `${up()}/src/hello` }, undefined, { headerMs: 50 });
    await new Promise((r) => setTimeout(r, 150));
    expect(await new Response(src.body).text()).toBe('hello');
  });
});

describe('sizes', () => {
  it('gives up on a size lookup that never answers', async () => {
    const start = Date.now();
    await expect(sizes([{ name: 'hang.bin', url: `${up()}/src/hang`, size: null }], { headerMs: 50 })).rejects.toThrow(
      'hang.bin: size lookup failed: no answer in 50 ms',
    );
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
