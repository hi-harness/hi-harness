import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runtimeMemoryConfiguration } from '../../runtime-service/dist/launch/memory-configuration.js';

const account = {
  endpoint: 'https://example.com/v1/embeddings',
  model: 'text-embedding-3-small',
  async headers() {
    throw new Error('Configuration should not call inference');
  },
};
const context = {
  scope: { tenantId: 'local', accountId: 'test', agentId: 'default' },
  principalId: 'test',
  requestId: randomUUID(),
  traceId: randomUUID(),
};
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'hh-memory-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('new and upgraded installations default to local on supported hardware', async (t) => {
  const fresh = await fixture(t);
  const legacy = await fixture(t);
  await mkdir(join(legacy, 'auth'));
  await writeFile(
    join(legacy, 'auth', 'embedding.json'),
    JSON.stringify({ selection: JSON.stringify({ mode: 'keyword' }) }),
    { mode: 0o600 },
  );
  for (const directory of [fresh, legacy]) {
    const config = await runtimeMemoryConfiguration(undefined, directory, account);
    assert.equal(config.memory.enabled, true);
    assert.equal(config.memory.embedding, undefined);
    const first = await config.settings.status(context);
    assert.equal(first.selected, first.localAvailable ? 'local' : 'keyword');
    assert.equal(first.active, 'keyword');
    if (first.localAvailable) {
      const stored = JSON.parse(await readFile(join(directory, 'auth', 'embedding.json'), 'utf8'));
      assert.deepEqual(JSON.parse(stored.selection).requested, {
        mode: 'local',
      });
    }
    config.setActivationHandler(async (configuration) => assert.equal(configuration, undefined));
    const chosen = await config.settings.update(context, { mode: 'keyword' });
    assert.equal(chosen.restartRequired, false);
    await config.close();
    const restarted = await runtimeMemoryConfiguration(undefined, directory, account);
    assert.equal((await restarted.settings.status(context)).selected, 'keyword');
    assert.equal(await restarted.startInitialDownload(), false);
    await restarted.close();
  }
});

test('local installation retries on the next launch while the component is missing', async (t) => {
  const directory = await fixture(t);
  const config = await runtimeMemoryConfiguration({}, directory);
  if (!(await config.settings.status(context)).localAvailable) {
    t.skip('requires a supported local embedding platform');
    return;
  }
  const fetchBefore = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(null, { status: 404 });
  };
  t.after(() => (globalThis.fetch = fetchBefore));
  assert.equal(await config.startInitialDownload(), false);
  const failed = await config.settings.status(context);
  assert.equal(failed.download.state, 'failed');
  assert.equal(failed.selected, 'local');
  assert.equal(failed.active, 'keyword');
  assert.ok(requests > 0);
  const attempted = requests;
  await config.close();
  const restarted = await runtimeMemoryConfiguration({}, directory);
  assert.equal(await restarted.startInitialDownload(), false);
  assert.ok(requests > attempted);
  assert.equal((await restarted.settings.status(context)).selected, 'local');
  await restarted.close();
  await writeFile(
    join(directory, 'auth', 'embedding.json'),
    JSON.stringify({ selection: JSON.stringify({ mode: 'local' }) }),
  );
  const savedLocal = await runtimeMemoryConfiguration({}, directory);
  const beforeRetry = requests;
  assert.equal(await savedLocal.startInitialDownload(), false);
  assert.ok(requests > beforeRetry);
  await savedLocal.close();
});

test('an exhausted account embedding quota preserves the requested mode and verified fallback', async (t) => {
  const directory = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { code: 'insufficient_quota' } }, { status: 402 }),
  );
  const quotaAccount = { ...account, headers: async () => ({}) };
  const config = await runtimeMemoryConfiguration({}, directory, quotaAccount);
  config.setActivationHandler(async (configuration) => assert.equal(configuration, undefined));
  await config.settings.update(context, { mode: 'keyword' });
  const restarted = await runtimeMemoryConfiguration({}, directory, quotaAccount);
  await config.close();
  const unavailable = await restarted.settings.update(context, { mode: 'account', consent: true });
  assert.equal(unavailable.accountCheck, 'quota');
  assert.equal(unavailable.selected, 'account');
  assert.equal(unavailable.active, 'keyword');
  assert.equal(unavailable.restartRequired, false);
  await restarted.close();
  const restored = await runtimeMemoryConfiguration({}, directory, quotaAccount);
  const status = await restored.settings.status(context);
  assert.equal(status.selected, 'account');
  assert.equal(status.active, 'keyword');
  assert.equal(status.accountCheck, 'quota');
  const custom = await restored.settings.update(context, { mode: 'select-custom' });
  assert.equal(custom.selected, 'custom');
  assert.equal(custom.active, 'keyword');
  assert.equal(custom.accountCheck, undefined);
  await restored.close();
});

test('explicit Memory disable and custom API remain authoritative', async (t) => {
  const directory = await fixture(t);
  const disabled = { enabled: false, chunking: { strategy: 'window' } };
  assert.deepEqual(
    (await runtimeMemoryConfiguration(disabled, directory, account)).memory,
    disabled,
  );
  const custom = {
    enabled: true,
    embedding: {
      provider: 'openai-compatible',
      model: 'my-model',
      endpoint: 'https://example.com/v1/embeddings',
      tokenizerPath: './custom-tokens',
      maxInputTokens: 1024,
      dimensions: 768,
    },
  };
  const chosen = (await runtimeMemoryConfiguration(custom, directory, account)).memory;
  assert.deepEqual(chosen, custom);
});

test('an activation failure preserves the running mode and saved preference', async (t) => {
  const directory = await fixture(t);
  const memory = {
    enabled: true,
    embedding: {
      provider: 'openai-compatible',
      model: 'previous-model',
      endpoint: 'https://example.com/v1/embeddings',
      maxInputTokens: 512,
      dimensions: 2,
    },
  };
  const settings = await runtimeMemoryConfiguration(memory, directory);
  settings.setActivationHandler(async () => {
    throw new Error('index switch failed');
  });
  await assert.rejects(
    settings.settings.update(context, { mode: 'keyword' }),
    /index switch failed/,
  );
  assert.equal((await settings.settings.status(context)).active, 'configured');
  assert.equal((await settings.settings.status(context)).selected, 'configured');
  await settings.close();
  const reloaded = await runtimeMemoryConfiguration(memory, directory);
  assert.equal((await reloaded.settings.status(context)).active, 'configured');
  await reloaded.close();
});
