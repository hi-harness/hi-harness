import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harnessModelProtocols } from '../../packages/harness-adapter/dist/index.js';
import { createRuntimeHost } from '../../apps/runtime-service/dist/harnesses.js';
import { createMemoryBudgetResolver } from '../../apps/runtime-service/dist/bootstrap/memory/model-budget.js';
import { resolveModelMetadata } from '@hi-harness/contracts';

const context = {
  principalId: 'owner',
  scope: { tenantId: 'tenant', accountId: 'account', agentId: 'main' },
  requestId: 'test',
  traceId: 'test',
};
test('runtime profiles advertise transport-specific, managed-only registration capabilities', async (t) => {
  const http = ['responses', 'chat-completions'];
  const acp = [...http, 'anthropic-messages', 'gemini'];
  assert.deepEqual(harnessModelProtocols('opencode'), http);
  assert.deepEqual(harnessModelProtocols('opencode', 'http'), http);
  assert.deepEqual(harnessModelProtocols('opencode', 'acp'), acp);
  const host = createRuntimeHost({ profiles: [] });
  t.after(() => host.close());
  const external = { baseUrl: 'http://localhost:8080', directory: '/tmp' };
  const gateway = { url: 'ws://localhost:8090', agentId: 'main' };
  for (const [profileId, kind, options, expected] of [
    ['acp', 'opencode', { transport: 'acp', directory: '/tmp' }, acp],
    ['http', 'opencode', external, []],
    ['managed-http', 'opencode', { ...external, writeProviders: async () => {} }, http],
    ['external', 'openclaw', gateway, []],
    ['managed', 'openclaw', { ...gateway, managedGateway: true }, http],
    ['gemini', 'gemini', { cwd: '/tmp' }, []],
    ['claude', 'claude-code', { cwd: '/tmp' }, ['anthropic-messages']],
  ]) {
    host.registerHarnessProfile({
      profileId,
      kind,
      hostId: 'local',
      scope: context.scope,
      driver: { kind, options },
    });
    assert.deepEqual(
      host.list(context).find((p) => p.profileId === profileId).modelProtocols,
      expected,
      profileId,
    );
  }
});

test('memory budgets use scoped metadata only and preserve unknown capacities', async () => {
  const resolve = createMemoryBudgetResolver(
    {
      async resolveMetadata(ctx, ref) {
        assert.equal(ctx, context);
        assert.equal(ref.model, 'example');
        return resolveModelMetadata(
          ref.configurationId
            ? { userOverride: { contextWindow: 8192, maxOutputTokens: 4096 } }
            : { liveCatalog: { maxInputTokens: 32768 } },
        );
      },
      complete: () => assert.fail('inference during planning'),
    },
    () => ({
      list: () => [{ profileId: 'native', kind: 'codex' }],
      cachedModels: () => [{ id: 'gpt-4.1', source: 'native', maxOutputTokens: 1024 }],
      models: () => assert.fail('discovery during planning'),
    }),
  );
  const configured = await resolve(context, {
    kind: 'settings',
    settings: { model: 'example', configurationId: 'saved' },
  });
  assert.equal(configured.sources.contextWindow, 'user-override');
  assert.equal(configured.outputBudget, 1024);
  assert.equal(configured.inputBudget, 6144);
  const account = await resolve(context, {
    kind: 'settings',
    settings: { model: 'example', accountProviderId: 'shared' },
  });
  assert.equal(account.maxInputTokens, 32768);
  assert.equal(account.contextWindow, undefined);
  const profile = await resolve(context, {
    kind: 'profile',
    profile: { profileId: 'native', model: 'gpt-4.1' },
  });
  assert.equal(profile.outputBudget, 1024);
  assert.equal(profile.sources.contextWindow, 'builtin-catalog');
  const direct = (endpoint) =>
    resolve(
      context,
      {
        kind: 'direct',
        direct: {
          endpoint,
          model: 'gpt-4.1',
          get apiKey() {
            return assert.fail('credential read during planning');
          },
        },
      },
      5000,
    );
  assert.equal((await direct('https://api.openai.com/v1/chat/completions')).outputBudget, 5000);
  const unknown = await direct('https://private.example/v1/chat/completions');
  assert.equal(unknown.contextWindow, undefined);
  assert.equal(unknown.inputBudget, 16384);
  assert.equal(unknown.sources.contextWindow, 'unknown');
});

test('Anthropic bearer credentials require Claude Code and otherwise fall back to a compatible endpoint', async () => {
  const { chooseModelEndpoint } = await import('../../packages/runtime/dist/index.js');
  const anthropic = {
    protocol: 'anthropic-messages',
    authHeader: 'authorization',
    baseUrl: 'https://example.org',
  };
  const chat = { protocol: 'chat-completions', baseUrl: 'https://example.org/v1' };
  const provider = { endpoints: [anthropic, chat], preferredProtocol: anthropic.protocol };
  const all = [anthropic.protocol, chat.protocol];
  assert.equal(chooseModelEndpoint(provider, {}, all, 'pi'), chat);
  assert.equal(chooseModelEndpoint(provider, {}, all, 'opencode'), chat);
  assert.equal(chooseModelEndpoint(provider, {}, all, 'claude-code'), anthropic);
  assert.equal(chooseModelEndpoint(provider, {}), anthropic);
});

test('native metadata snapshots are scoped, isolated, and never trigger model discovery', async (t) => {
  const { createRuntimeHost: createHost } = await import('../../packages/runtime/dist/index.js');
  let reads = 0;
  const host = createHost({}, [
    {
      kind: 'codex',
      profileId: 'main',
      hostId: 'local',
      inference: {
        async models() {
          reads++;
          return [
            {
              id: 'native',
              source: 'native',
              name: 'Display',
              contextWindow: 8192,
              apiKey: 'fixture',
            },
          ];
        },
      },
    },
  ]);
  t.after(() => host.close());
  assert.deepEqual(host.cachedModels(context, 'main'), []);
  assert.equal(reads, 0);
  await host.nativeInferenceModels(context, 'main');
  const [entry] = host.cachedModels(context, 'main');
  assert.equal(entry.contextWindow, 8192);
  assert.equal(entry.apiKey, undefined);
  entry.contextWindow = 1;
  assert.equal(host.cachedModels(context, 'main')[0].contextWindow, 8192);
  assert.deepEqual(host.cachedModels({ ...context, principalId: 'someone-else' }, 'main'), []);
  assert.equal(reads, 1);
});

test('managed OpenCode overlay preserves the bridge and concurrent providers during disposal', async (t) => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { managedProviderOverlay } = await import(
    '../../apps/runtime-service/dist/launch/managed-harnesses.js'
  );
  const root = await mkdtemp(join(tmpdir(), 'hh-opencode-overlay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'opencode.json');
  const bridge = { plugin: ['file:///bridge.mjs'] };
  const write = managedProviderOverlay(file, bridge);
  const read = async () => JSON.parse(await readFile(file, 'utf8'));
  const a = { name: 'First' };
  const b = { name: 'Second' };
  await Promise.all([write({ a }), write({ b })]);
  assert.deepEqual(await read(), { ...bridge, provider: { a, b } });
  await write({}, ['a']);
  assert.deepEqual(await read(), { ...bridge, provider: { b } });
});
