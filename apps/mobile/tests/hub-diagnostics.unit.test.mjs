import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

test('Hub diagnostics require an opted-in debug build, bound the cache and clear queued writes', async (t) => {
  const env = process.env.EXPO_PUBLIC_HH_ICE_DEBUG;
  const cache = { content: '', shares: [] };
  globalThis.hubTestCache = cache;
  const mocks = {
    'expo-application':
      'export const ApplicationReleaseType={DEVELOPMENT:3};export async function getIosApplicationReleaseTypeAsync(){return 5}',
    'expo-file-system': `
      const cache=globalThis.hubTestCache;
      export const Paths={cache:'cache'};
      export class File {
        constructor(dir, name) { this.uri=dir+'/'+name; }
        get size(){return cache.content.length}
        get exists(){return this.size>0}
        textSync(){return cache.content}
        write(text){cache.content=text}
        delete(){cache.content=''}
      }`,
    'expo-sharing':
      'export async function shareAsync(uri){globalThis.hubTestCache.shares.push(uri)}',
  };
  const hooks = registerHooks({
    resolve(id, ctx, next) {
      return Object.hasOwn(mocks, id)
        ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks[id]) }
        : next(id, ctx);
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.hubTestCache;
    delete globalThis.__DEV__;
    if (env === undefined) delete process.env.EXPO_PUBLIC_HH_ICE_DEBUG;
    else process.env.EXPO_PUBLIC_HH_ICE_DEBUG = env;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hubDebugEnabled, recordHubDiagnostic, shareHubDiagnostics, clearHubDiagnostics } =
    await import('../dist/transport/hub-diagnostics.js');
  delete process.env.EXPO_PUBLIC_HH_ICE_DEBUG;
  globalThis.__DEV__ = true;
  assert.equal(await hubDebugEnabled(), false);
  process.env.EXPO_PUBLIC_HH_ICE_DEBUG = '1';
  globalThis.__DEV__ = false;
  assert.equal(await hubDebugEnabled(), false);
  globalThis.__DEV__ = true;
  assert.equal(await hubDebugEnabled(), true);
  assert.equal(await shareHubDiagnostics(), false);
  for (let i = 0; i < 300; i++)
    recordHubDiagnostic({ event: 'stats', elapsedMs: i, details: { sample: 'x'.repeat(1024) } });
  assert.equal(await shareHubDiagnostics(), true);
  assert.deepEqual(cache.shares, ['cache/hub-ice.jsonl']);
  assert.ok(cache.content.length <= 256 * 1024);
  const data = cache.content
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(data[0].elapsedMs > 0);
  assert.equal(data.at(-1).elapsedMs, 299);
  recordHubDiagnostic({ event: 'fallback' });
  clearHubDiagnostics();
  t.mock.timers.tick(500);
  assert.equal(cache.content, '');
  assert.equal(await shareHubDiagnostics(), false);
});
