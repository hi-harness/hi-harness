import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

test('loading the Runtime plugin host keeps validation and scaffolding dependencies lazy', async (t) => {
  const optional = new Set(['acorn', 'acorn-walk', './create.js']);
  const sdk = new URL('../dist/', import.meta.url).href;
  const loaded = new Set();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(sdk) && optional.has(specifier)) loaded.add(specifier);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const host = await import('@hi-harness/plugin-sdk');
  assert.equal(typeof host.createPluginHost, 'function');
  assert.deepEqual([...loaded], []);

  const files = [
    {
      path: 'package.json',
      data: JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        type: 'module',
        hhPlugin: { kind: 'extension', entry: 'entry.js' },
      }),
    },
    {
      path: 'entry.js',
      data: "export default {manifest: {id:'fixture',version:'1.0.0',kind:'extension',contractVersion:1,implementation:'implemented'},async create(){}}",
    },
  ].map(({ path, data }) => ({ path, data: Buffer.from(data).toString('base64') }));
  const trial = host.parsePluginTrialInput({ files });
  assert.deepEqual([...loaded], []);
  assert.equal((await host.inspectPluginTrial(trial)).pluginId, 'fixture');
  assert.deepEqual(loaded, new Set(['acorn', 'acorn-walk']));
});
