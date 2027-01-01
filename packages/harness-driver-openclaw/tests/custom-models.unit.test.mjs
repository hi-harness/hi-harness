import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenClawDriver } from '../dist/index.js';

test('OpenClawDriver forwards reasoning and compat in config.patch when set and omits them when unset', async (t) => {
  const driver = new OpenClawDriver({
    url: 'ws://127.0.0.1:1',
    token: 'test-token',
    timeoutMs: 60000,
    customModels: [
      {
        id: 'deepseek-r',
        contextWindow: 8192,
        maxInputTokens: 5000,
        maxOutputTokens: 2048,
        provider: 'hh-reasoning',
        protocol: 'chat-completions',
        baseUrl: 'http://127.0.0.1:8000/v1',
        apiKey: 'local-key',
        reasoning: true,
        compat: {
          supportsReasoningEffort: true,
          thinkingFormat: 'deepseek',
        },
      },
      {
        id: 'input-only',
        provider: 'hh-input',
        protocol: 'responses',
        baseUrl: 'http://127.0.0.1:8002/v1',
        maxInputTokens: 8192,
      },
      {
        id: 'plain-chat',
        provider: 'hh-plain',
        protocol: 'chat-completions',
        baseUrl: 'http://127.0.0.1:8001/v1',
      },
    ],
  });

  // Replace live gateway client with a deterministic mock so no socket/timer leaks.
  clearTimeout(driver.handshakeTimer);
  driver.client.stop();
  driver.ready = Promise.resolve();
  t.after(async () => {
    await driver.dispose();
  });

  let patchedRaw;
  driver.client = {
    stop() {},
    async stopAndWait() {},
    async request(method, params) {
      if (method === 'config.get') {
        return { hash: 'rev-1', config: {} };
      }
      if (method === 'config.patch') {
        patchedRaw = JSON.parse(params.raw);
        return { ok: true };
      }
      if (method === 'models.list') {
        return {
          models: [
            { id: 'deepseek-r', provider: 'hh-reasoning', name: 'deepseek-r' },
            { id: 'input-only', provider: 'hh-input', name: 'input-only' },
            { id: 'plain-chat', provider: 'hh-plain', name: 'plain-chat' },
          ],
        };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  };

  await driver.prepareModels();

  assert.ok(patchedRaw, 'config.patch should have been called');
  assert.equal(patchedRaw.agents, undefined);
  const reasoningEntry = patchedRaw.models.providers['hh-reasoning'].models[0];
  assert.equal(reasoningEntry.contextWindow, 8192);
  assert.equal(reasoningEntry.maxTokens, 2048);
  assert.equal(reasoningEntry.reasoning, true);
  assert.equal('contextWindow' in patchedRaw.models.providers['hh-input'].models[0], false);
  assert.deepEqual(reasoningEntry.compat, {
    supportsReasoningEffort: true,
    thinkingFormat: 'deepseek',
  });

  const plainEntry = patchedRaw.models.providers['hh-plain'].models[0];
  assert.equal('contextWindow' in plainEntry, false);
  assert.equal('maxTokens' in plainEntry, false);
  assert.equal('reasoning' in plainEntry, false);
  assert.equal('compat' in plainEntry, false);
});

test('OpenClaw serializes managed writes, retries stale revisions and removes only owned entries', async (t) => {
  const model = {
    id: 'fixture',
    provider: 'hh-user-fixture',
    protocol: 'responses',
    baseUrl: 'https://example.invalid/v1',
    contextWindow: 8192,
  };
  const patches = [];
  let version = 0,
    pending = false;
  function create(managedGateway, customModels = [model]) {
    const driver = new OpenClawDriver({
      url: 'ws://127.0.0.1:2',
      token: 'fixture',
      managedGateway,
      customModels,
    });
    clearTimeout(driver.handshakeTimer);
    driver.client.stop();
    driver.ready = Promise.resolve();
    driver.client = {
      stopAndWait: async () => {},
      request: async (method, params) => {
        if (method === 'models.list')
          return {
            models: [
              { id: model.id, provider: model.provider },
              { id: 'other', provider: 'native' },
            ],
          };
        if (method === 'config.get') {
          assert.equal(pending, false);
          pending = true;
          await new Promise((resolve) => setImmediate(resolve));
          return {
            hash: String(version),
            config: {
              agents: {
                defaults: { model: { primary: 'native/other' }, models: { 'native/other': {} } },
              },
            },
          };
        }
        assert.equal(method, 'config.patch');
        assert.equal(params.baseHash, String(version));
        pending = false;
        if (++version === 1) throw new Error('config changed since last load');
        const patch = JSON.parse(params.raw);
        assert.deepEqual(
          params.replacePaths,
          patch.models.providers[model.provider] === null
            ? ['models.providers.hh-user-fixture.models']
            : undefined,
        );
        patches.push(patch);
        return {};
      },
    };
    t.after(() => driver.dispose());
    return driver;
  }
  await create(false).listModels();
  await create(undefined).listModels();
  assert.equal(version, 0);
  const first = create(true),
    replacement = create(true);
  await Promise.all([first.listModels(), replacement.listModels()]);
  assert.equal(version, 3);
  assert.equal(patches[0].models.providers[model.provider].models[0].contextWindow, 8192);
  assert.deepEqual(patches[0].agents.defaults, {
    models: { 'hh-user-fixture/fixture': { alias: 'fixture' } },
  });
  const observer = create(true, []);
  assert.deepEqual(
    (await observer.listModels()).map((m) => m.source),
    ['custom', 'native'],
  );
  await first.dispose();
  assert.equal(patches.length, 2);
  await replacement.dispose();
  assert.deepEqual(patches.at(-1), {
    models: { providers: { 'hh-user-fixture': null } },
    agents: { defaults: { models: { 'hh-user-fixture/fixture': null } } },
  });
});
