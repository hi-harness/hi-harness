import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createRuntimeModelSettings,
  withModelReferenceChecks,
  createSidechatTitleSettings,
} from '../../packages/runtime/dist/index.js';
const context = {
  scope: { tenantId: 'test', accountId: 'synthetic', agentId: 'pa' },
  principalId: 'synthetic',
  requestId: 'r',
  traceId: 't',
};
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hh-configured-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const keys = new Map();
  const secrets = {
    write: async (id, key) => keys.set(id, key),
    read: async (id) => keys.get(id),
    delete: async (id) => keys.delete(id),
  };
  const settings = createRuntimeModelSettings({ storage, secrets, providers: [], ...options });
  t.after(async () => {
    await settings.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  return { ...settings, storage, keys, secrets };
}
const draft = {
  expectedRevision: null,
  name: 'Team',
  endpoints: [{ protocol: 'responses', baseUrl: 'https://example.org/v1' }],
  apiKey: 'key-1',
  models: [{ name: 'Test', model: 'custom', metadataOverrides: { maxOutputTokens: 30 } }],
};
const target = { kind: 'codex', profileId: 'test', protocols: ['responses'] };
test('child UUID, stable identity, private binding, scoped reads, and guarded replacement', async (t) => {
  const { api, selection, registry, resolveMetadata, storage, keys, secrets } = await fixture(t);
  const saved = await api.saveConfiguredModelProvider(context, draft);
  assert.ok(!JSON.stringify(saved).includes('key-1'));
  const [model] = await registry.list(context, target);
  const ref = await selection(context, { ...model, reasoningEffort: 'low' });
  assert.equal(ref.reasoningEffort, 'low');
  await assert.rejects(selection(context, { ...ref, id: 'wrong' }), { code: 'conflict' });
  await assert.rejects(selection(context, { ...ref, accountProviderId: 'x' }), {
    code: 'invalid_request',
  });
  await assert.rejects(selection({ ...context, principalId: 'other' }, ref), { code: 'not_found' });
  await assert.rejects(
    api.save(context, {
      ...draft.endpoints[0],
      id: ref.configurationId,
      name: 'collision',
      model: 'test',
      expectedRevision: null,
      apiKey: 'temp',
    }),
    { code: 'conflict' },
  );
  assert.equal(keys.size, 1);
  const first = await registry.resolve(context, target, ref, 'chat');
  assert.equal(first.model.baseUrl, 'https://example.org/v1');
  assert.equal(first.beginRun, undefined);
  const update = {
    ...draft,
    id: saved.id,
    expectedRevision: saved.revision,
    models: [{ ...draft.models[0], id: ref.configurationId }],
    apiKey: 'key-2',
  };
  await assert.rejects(
    api.saveConfiguredModelProvider(context, {
      ...update,
      apiKey: undefined,
      endpoints: [{ protocol: 'responses', baseUrl: 'https://other.example' }],
    }),
    { code: 'invalid_request' },
  );
  const rotated = await api.saveConfiguredModelProvider(context, update);
  const second = await registry.resolve(context, target, ref, 'chat');
  assert.equal(first.model.provider, second.model.provider);
  assert.notEqual(first.bindingFingerprint, second.bindingFingerprint);
  assert.equal(second.model.apiKey, 'key-2');
  const title = createSidechatTitleSettings(storage, async () => ({
    options: [{ selection: { model: model.id, configurationId: model.configurationId } }],
  }));
  await title(context, { model: { configurationId: ref.configurationId, model: 'custom' } });
  // Active one-shot inference still blocks deletion until released.
  const oneShot = await registry.resolve(context, target, ref, 'chat', 'one-shot');
  await assert.rejects(api.deleteConfiguredModelProvider(context, saved.id, rotated.revision), {
    code: 'conflict',
  });
  oneShot.release();
  secrets.read = () => assert.fail('metadata read requested a secret');
  assert.equal(
    (await resolveMetadata(context, { configurationId: ref.configurationId, model: ref.id }))
      .maxOutputTokens,
    30,
  );
  // Once no run is active, deleting the provider succeeds and detaches idle settings.
  await api.deleteConfiguredModelProvider(context, saved.id, rotated.revision);
  assert.deepEqual(await title(context), { model: null });
  assert.equal(keys.size, 0);
});
test('all four native protocols use the selected endpoint, auth and output capacity', async (t) => {
  const { api, complete } = await fixture(t);
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      url: req.url,
      headers: req.headers,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null,
    });
    const response =
      req.method === 'GET'
        ? req.url.includes('v1beta')
          ? { models: [{ name: 'models/custom', inputTokenLimit: 123 }] }
          : { data: [{ id: 'custom', max_input_tokens: 123, context_length: 123 }] }
        : req.url.endsWith('/responses')
          ? {
              status: 'completed',
              output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
            }
          : req.url.endsWith('/messages')
            ? { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }
            : req.url.endsWith(':generateContent')
              ? { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] }
              : { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] };
    res.end(JSON.stringify(response));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/team';
  for (const [protocol, path, header] of [
    ['responses', '/v1/responses', 'authorization'],
    ['chat-completions', '/v1/chat/completions', 'authorization'],
    ['anthropic-messages', '/v1/messages', 'x-api-key'],
    ['gemini', '/v1beta/models/custom:generateContent', 'x-goog-api-key'],
  ]) {
    const endpoint = { baseUrl: base + (protocol === 'gemini' ? '/v1beta' : '/v1'), protocol };
    const saved = await api.saveConfiguredModelProvider(context, {
      ...draft,
      endpoints: [endpoint],
    });
    const input = { providerConfigId: saved.id, protocol };
    await assert.rejects(api.discoverProviderCatalog(context, { ...input, baseUrl: base }), {
      code: 'invalid_request',
    });
    const result = await api.discoverProviderCatalog(context, input);
    assert.equal(result.models.length, 1);
    assert.equal(
      requests.at(-1).url,
      protocol === 'gemini'
        ? '/team/v1beta/models?pageSize=200'
        : protocol === 'anthropic-messages'
          ? '/team/v1/models?limit=1000'
          : '/team/v1/models',
    );
    assert.deepEqual(await api.testProviderEndpoint(context, { ...input, model: 'custom' }), {
      ok: true,
    });
    assert.equal(
      await complete(context, {
        configurationId: saved.models[0].id,
        model: 'custom',
        prompt: 'hi',
        signal: AbortSignal.timeout(1000),
        maxOutputTokens: 100,
      }),
      'ok',
    );
    const { body, url, headers } = requests.at(-1);
    assert.equal(url, '/team' + path);
    assert.equal(headers[header], header === 'authorization' ? 'Bearer key-1' : 'key-1');
    assert.equal(
      body.max_output_tokens ?? body.max_tokens ?? body.generationConfig.maxOutputTokens,
      30,
    );
  }
});

test('concurrent rotations discard the losing credential and keep the accepted one', async (t) => {
  const { api, keys, registry } = await fixture(t);
  const saved = await api.saveConfiguredModelProvider(context, draft);
  const results = await Promise.allSettled(
    ['second', 'third'].map((apiKey) =>
      api.saveConfiguredModelProvider(context, {
        ...draft,
        id: saved.id,
        expectedRevision: saved.revision,
        models: [{ ...draft.models[0], id: saved.models[0].id }],
        apiKey,
      }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'conflict');
  const [model] = await registry.list(context, target);
  const route = await registry.resolve(context, target, model, 'chat');
  assert.deepEqual(new Set(keys.values()), new Set(['key-1', route.model.apiKey]));
  const updated = results.find((r) => r.status === 'fulfilled').value;
  await api.deleteConfiguredModelProvider(context, saved.id, updated.revision);
  assert.equal(keys.size, 0);
});

test('discovery commits complete pages only, preserves snapshots on failure, and scopes them by endpoint', async (t) => {
  const { api, registry } = await fixture(t);
  const endpoint = { protocol: 'gemini', baseUrl: 'https://example.org/team' };
  const saved = await api.saveConfiguredModelProvider(context, {
    ...draft,
    endpoints: [endpoint, ...draft.endpoints],
  });
  const input = { providerConfigId: saved.id, protocol: 'gemini' };
  const requests = [];
  const pages = [
    { models: [{ name: 'models/custom', inputTokenLimit: 100 }], nextPageToken: 'a+b' },
    { models: [{ name: 'models/other' }] },
  ];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'error');
    requests.push(url);
    return Response.json(pages.shift());
  });
  const result = await api.discoverProviderCatalog(context, input);
  assert.equal(result.models.length, 2);
  assert.equal(new URL(requests[1]).searchParams.get('pageToken'), 'a+b');
  const bad = { models: [{ name: 'models/custom', inputTokenLimit: 1 }], nextPageToken: 'bad' };
  pages.push(bad, bad);
  await assert.rejects(api.discoverProviderCatalog(context, input), { code: 'unavailable' });
  pages.push({ models: Array.from({ length: 2001 }, (_, i) => ({ name: 'models/' + i })) });
  await assert.rejects(api.discoverProviderCatalog(context, input), { code: 'too_large' });
  pages.push({ models: [], ignored: 'x'.repeat(2 * 1024 * 1024) });
  await assert.rejects(api.discoverProviderCatalog(context, input), { code: 'too_large' });
  assert.equal((await api.configuredModelProviders(context))[0].revision, result.revision);
  const [gemini] = await registry.list(context, { ...target, protocols: ['gemini'] });
  assert.equal(gemini.maxInputTokens, 100);
  const [responses] = await registry.list(context, target);
  assert.equal(responses.maxInputTokens, undefined);
});

test('provider deletion detaches idle chat and setting selections cleanly and blocks stale writes afterward', async (t) => {
  const { api, storage } = await fixture(t);
  const saved = await api.saveConfiguredModelProvider(context, draft);
  const model = { configurationId: saved.models[0].id, model: 'custom' };
  const runtimeModel = { id: 'custom', configurationId: saved.models[0].id };
  const settings = withModelReferenceChecks(storage);
  const save = (
    collection,
    value,
    id = collection === 'output-settings' ? context.principalId : 'current',
  ) =>
    settings.transaction(context, (tx) =>
      tx.put(collection, {
        id,
        expectedRevision: null,
        value,
      }),
    );
  await save('output-settings', { quietEnabled: true, reviewModel: model });
  await save('memory-generation-config', {
    recallProvider: 'local',
    model,
    graphModel: { model },
  });
  await save(
    'agent-runtime-selection',
    { profileId: 'codex', model: runtimeModel, permission: 'auto' },
    'default',
  );
  await save(
    'conversation-runtime-selection',
    { profileId: 'codex', model: runtimeModel, permission: 'ask' },
    'conv-1',
  );
  await save('goal-runtime-model', { profileId: 'codex', model: runtimeModel }, 'goal-1');

  await api.deleteConfiguredModelProvider(context, saved.id, saved.revision);

  await storage.transaction(context, async (tx) => {
    assert.deepEqual((await tx.get('output-settings', context.principalId))?.value, {
      quietEnabled: true,
    });
    assert.deepEqual((await tx.get('memory-generation-config', 'current'))?.value, {
      recallProvider: 'local',
    });
    assert.deepEqual((await tx.get('agent-runtime-selection', 'default'))?.value, {
      profileId: 'codex',
      permission: 'auto',
    });
    assert.deepEqual((await tx.get('conversation-runtime-selection', 'conv-1'))?.value, {
      profileId: 'codex',
      permission: 'ask',
    });
    assert.equal(await tx.get('goal-runtime-model', 'goal-1'), null);
  });

  await assert.rejects(save('output-settings', { reviewModel: model }), { code: 'not_found' });
  await assert.rejects(save('memory-generation-config', { model }), { code: 'not_found' });
  await assert.rejects(save('memory-generation-config', { graphModel: { model } }), {
    code: 'not_found',
  });
});

test('driver protocol negotiation skips unsupported authentication and validates malformed URLs', async (t) => {
  const { api, registry } = await fixture(t);
  await assert.rejects(
    api.discoverProviderCatalog(context, { protocol: 'gemini', baseUrl: 'invalid' }),
    { code: 'invalid_request' },
  );
  await api.saveConfiguredModelProvider(context, {
    ...draft,
    preferredProtocol: 'responses',
    endpoints: [
      { ...draft.endpoints[0], authHeader: 'x-api-key' },
      { protocol: 'anthropic-messages', baseUrl: 'https://example.org' },
    ],
  });
  assert.deepEqual(await registry.list(context, target), []);
  const [chosen] = await registry.list(context, {
    ...target,
    protocols: ['responses', 'anthropic-messages'],
  });
  assert.equal(chosen.protocol, 'anthropic-messages');
});

function mockDiscovery(t) {
  t.mock.method(globalThis, 'fetch', async (_url, { headers }) =>
    Response.json({
      data: [
        { id: 'custom', context_length: headers.authorization === 'Bearer key-1' ? 32768 : 8192 },
      ],
    }),
  );
}

test('direct discovery applies on first save, survives unchanged credentials and expires on rotation', async (t) => {
  const { api, registry, resolveMetadata } = await fixture(t);
  mockDiscovery(t);
  const discover = (apiKey) =>
    api.discoverProviderCatalog(context, { ...draft.endpoints[0], apiKey });
  const first = await discover(' key-1 ');
  assert.ok(first.discoveryToken);
  assert.equal(first.models[0].metadata.contextWindow, 32768);
  first.models[0].metadata.contextWindow = 1;
  let saved = await api.saveConfiguredModelProvider(context, {
    ...draft,
    discoveryTokens: [first.discoveryToken],
  });
  const ref = { configurationId: saved.models[0].id, model: 'custom' };
  async function check(window) {
    const source = window ? 'live-catalog' : 'unknown';
    assert.equal(saved.discoveryCredentialByEndpoint, undefined);
    assert.deepEqual(saved.models[0].metadataOverrides, draft.models[0].metadataOverrides);
    assert.equal(saved.models[0].resolvedMetadata.contextWindow, window);
    assert.equal(saved.models[0].resolvedMetadata.sources.contextWindow, source);
    const [model] = await registry.list(context, target);
    assert.equal(model.contextWindow, window);
    assert.equal(model.metadataSources.contextWindow, source);
    const metadata = await resolveMetadata(context, ref);
    assert.equal(metadata.contextWindow, window);
    assert.equal(metadata.sources.contextWindow, source);
  }
  async function update(fields) {
    saved = await api.saveConfiguredModelProvider(context, {
      ...draft,
      id: saved.id,
      expectedRevision: saved.revision,
      apiKey: undefined,
      models: [{ ...draft.models[0], id: ref.configurationId }],
      ...fields,
    });
  }
  await check(32768);
  await update({ name: 'Renamed' });
  await check(32768);
  await update({ apiKey: 'key-2' });
  await check(undefined);
  const fresh = await discover('key-3');
  await update({ apiKey: 'key-3', discoveryTokens: [fresh.discoveryToken] });
  await check(8192);
  await update({ endpoints: [{ ...draft.endpoints[0], authHeader: 'x-api-key' }] });
  assert.equal(saved.models[0].resolvedMetadata.sources.contextWindow, 'unknown');
  assert.equal((await resolveMetadata(context, ref)).contextWindow, undefined);
  const refreshed = await api.discoverProviderCatalog(context, {
    providerConfigId: saved.id,
    protocol: 'responses',
  });
  assert.ok(refreshed.discoveryToken);
  [saved] = await api.configuredModelProviders(context);
  assert.equal(saved.revision, refreshed.revision);
  assert.equal(saved.models[0].resolvedMetadata.contextWindow, 8192);
  await update({
    apiKey: null,
    endpoints: saved.endpoints,
    discoveryTokens: [refreshed.discoveryToken],
  });
  assert.equal(saved.models[0].resolvedMetadata.sources.contextWindow, 'unknown');
});

test('discovery tokens reject forged, foreign, mismatched and expired snapshots', async (t) => {
  const { api } = await fixture(t);
  mockDiscovery(t);
  const { discoveryToken } = await api.discoverProviderCatalog(context, {
    ...draft.endpoints[0],
    apiKey: draft.apiKey,
  });
  const request = { ...draft, discoveryTokens: [discoveryToken] };
  for (const [owner, changes] of [
    [context, { discoveryTokens: [randomUUID()] }],
    [{ ...context, principalId: 'other' }, {}],
    [{ ...context, scope: { ...context.scope, agentId: 'other' } }, {}],
    [context, { apiKey: 'different' }],
    [context, { endpoints: [{ ...draft.endpoints[0], baseUrl: 'https://example.org/other' }] }],
    [context, { endpoints: [{ ...draft.endpoints[0], protocol: 'chat-completions' }] }],
    [context, { endpoints: [{ ...draft.endpoints[0], authHeader: 'x-api-key' }] }],
  ]) {
    const saved = await api.saveConfiguredModelProvider(owner, { ...request, ...changes });
    assert.equal(saved.models[0].resolvedMetadata.sources.contextWindow, 'unknown');
  }
  for (const discoveryTokens of [['invalid'], Array(9).fill(discoveryToken)]) {
    await assert.rejects(api.saveConfiguredModelProvider(context, { ...draft, discoveryTokens }), {
      code: 'invalid_request',
    });
  }
  const future = Date.now() + 16 * 60 * 1000;
  t.mock.method(Date, 'now', () => future);
  const expired = await api.saveConfiguredModelProvider(context, request);
  assert.equal(expired.models[0].resolvedMetadata.sources.contextWindow, 'unknown');
});

test('legacy catalogs without fingerprints require unchanged credentials and headers', async (t) => {
  const { api, storage } = await fixture(t);
  for (const [fields, expected] of [
    [{}, 'live-catalog'],
    [{ apiKey: 'key-1' }, 'unknown'],
    [{ endpoints: [{ ...draft.endpoints[0], authHeader: 'x-api-key' }] }, 'unknown'],
  ]) {
    const saved = await api.saveConfiguredModelProvider(context, draft);
    const row = await storage.transaction(context, async (tx) => {
      const collection = 'runtime-model-providers';
      const { value } = await tx.get(collection, saved.id);
      delete value.discoveryCredentialByEndpoint;
      value.discoveryByEndpoint = {
        [JSON.stringify(['responses', draft.endpoints[0].baseUrl])]: [
          { id: 'custom', name: 'Test', metadata: { contextWindow: 32768 } },
        ],
      };
      return tx.put(collection, { id: saved.id, expectedRevision: saved.revision, value });
    });
    const updated = await api.saveConfiguredModelProvider(context, {
      ...draft,
      id: saved.id,
      expectedRevision: row.revision,
      apiKey: undefined,
      models: [{ ...draft.models[0], id: saved.models[0].id }],
      ...fields,
    });
    assert.equal(updated.models[0].resolvedMetadata.sources.contextWindow, expected);
  }
});

test('legacy saves accept only Responses and Chat Completions', async (t) => {
  const { api } = await fixture(t);
  const legacy = {
    expectedRevision: null,
    name: 'Legacy',
    model: 'legacy',
    baseUrl: draft.endpoints[0].baseUrl,
  };
  for (const protocol of ['anthropic-messages', 'gemini']) {
    await assert.rejects(api.save(context, { ...legacy, id: randomUUID(), protocol }), {
      code: 'invalid_request',
    });
  }
  for (const protocol of ['responses', 'chat-completions']) {
    const saved = await api.save(context, { ...legacy, id: randomUUID(), protocol });
    assert.equal(saved.protocol, protocol);
  }
});

test('account failures leave configured, legacy and healthy account models usable', async (t) => {
  const protocols = ['responses', 'chat-completions'];
  const runtimes = { pi: protocols };
  const pi = { kind: 'pi', profileId: 'pi', protocols };
  const providers = [
    {
      id: 'unavailable',
      name: 'Unavailable',
      runtimes: {
        get pi() {
          throw new Error('Provider unavailable');
        },
      },
    },
    {
      id: 'offline',
      name: 'Offline',
      runtimes,
      async models() {
        throw new Error('offline');
      },
    },
    {
      id: 'partial',
      name: 'Partial',
      runtimes,
      async models(_, protocol) {
        if (protocol === 'responses') throw new Error('Protocol offline');
        return [{ id: 'secondary', name: 'Secondary', contextWindow: 8192 }];
      },
    },
    {
      id: 'healthy',
      name: 'Healthy',
      runtimes,
      inferenceProtocol: 'chat-completions',
      async models(_, protocol) {
        return [
          {
            id: 'shared',
            name: 'Shared',
            available: protocol !== 'responses',
            contextWindow: protocol === 'responses' ? 32768 : 8192,
          },
        ];
      },
    },
  ];
  const { api, registry, resolveMetadata } = await fixture(t, { providers });
  await api.saveConfiguredModelProvider(context, draft);
  await api.save(context, {
    id: randomUUID(),
    expectedRevision: null,
    name: 'Legacy',
    model: 'legacy',
    ...draft.endpoints[0],
  });
  const listed = await registry.list(context, pi);
  assert.deepEqual(
    listed.map((m) => m.id),
    ['legacy', 'custom', 'secondary', 'shared'],
  );
  assert.deepEqual(
    (await api.providers(context)).map((p) => p.inferenceSupported),
    [false, false, false, true],
  );
  for (const model of listed.slice(2)) {
    assert.equal(model.protocol, 'chat-completions');
    assert.notEqual(model.available, false);
    assert.equal(model.contextWindow, 8192);
    const binding = await registry.resolve(context, pi, model, 'chat', 'one-shot');
    assert.equal(binding.model.protocol, model.protocol);
    assert.equal(binding.model.contextWindow, model.contextWindow);
    await binding.release();
  }
  const metadata = await resolveMetadata(context, {
    accountProviderId: 'healthy',
    model: 'shared',
  });
  assert.equal(metadata.contextWindow, 8192);
});

test('account metadata follows the inference protocol after other targets list the same model', async (t) => {
  const protocols = ['responses', 'chat-completions'];
  const source = {
    id: 'dual',
    name: 'Dual',
    runtimes: { pi: protocols },
    inferenceProtocol: 'responses',
    async models(_, protocol) {
      return [
        { id: 'shared', name: 'Shared', contextWindow: protocol === 'responses' ? 32768 : 8192 },
      ];
    },
  };
  const { api, registry, resolveMetadata } = await fixture(t, { providers: [source] });
  const ref = { accountProviderId: source.id, model: 'shared' };
  const pi = { kind: 'pi', profileId: 'pi', protocols };
  const [preferred] = await registry.list(context, pi);
  assert.equal(preferred.contextWindow, 32768);
  assert.equal(preferred.protocol, 'responses');
  const [alternate] = await registry.list(context, { ...pi, protocols: ['chat-completions'] });
  assert.equal(alternate.contextWindow, 8192);
  const metadata = await resolveMetadata(context, ref);
  assert.equal(metadata.contextWindow, preferred.contextWindow);
  assert.equal(metadata.sources.contextWindow, 'live-catalog');
  assert.equal(
    (await api.providerModels(context, source.id))[0].contextWindow,
    preferred.contextWindow,
  );
  assert.equal(
    (await resolveMetadata({ ...context, principalId: 'other' }, ref)).contextWindow,
    undefined,
  );
});

test('endpoint connection test accepts reasoning-truncated probe responses across all four protocols and maps HTTP-200 business errors', async (t) => {
  const { api } = await fixture(t);
  let reply = {};
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // consume body
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';

  for (const [protocol, payload] of [
    [
      'responses',
      {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] }],
      },
    ],
    [
      'chat-completions',
      {
        choices: [
          {
            finish_reason: 'length',
            message: { content: '', reasoning_content: 'thinking before reply' },
          },
        ],
      },
    ],
    [
      'anthropic-messages',
      {
        stop_reason: 'max_tokens',
        content: [{ type: 'thinking', thinking: 'thinking before reply' }],
      },
    ],
    [
      'gemini',
      {
        candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model' } }],
        usageMetadata: { thoughtsTokenCount: 64 },
      },
    ],
  ]) {
    reply = payload;
    assert.deepEqual(
      await api.testProviderEndpoint(context, {
        protocol,
        baseUrl,
        apiKey: 'key-1',
        model: 'reasoning-model',
      }),
      { ok: true },
      protocol,
    );
  }

  reply = { code: 401, msg: 'token expired or incorrect', success: false };
  assert.deepEqual(
    await api.testProviderEndpoint(context, {
      protocol: 'responses',
      baseUrl,
      apiKey: 'bad-key',
      model: 'reasoning-model',
    }),
    { ok: false, httpStatus: 401 },
  );

  reply = { error: { message: 'wrong shape' } };
  assert.deepEqual(
    await api.testProviderEndpoint(context, {
      protocol: 'responses',
      baseUrl,
      apiKey: 'key-1',
      model: 'reasoning-model',
    }),
    { ok: false, reason: 'protocol' },
  );

  for (const [protocol, payload, expected] of [
    [
      'responses',
      { status: 'completed', output: [{ type: 'reasoning' }], error: { message: 'failed' } },
      { ok: false, reason: 'protocol' },
    ],
    [
      'responses',
      { status: 'completed', output: [{ type: 'reasoning' }] },
      { ok: false, reason: 'protocol' },
    ],
    [
      'responses',
      {
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [{ type: 'reasoning' }],
      },
      { ok: false, reason: 'protocol' },
    ],
    [
      'chat-completions',
      { choices: [{ finish_reason: 'stop', message: { content: '', reasoning: 'thought' } }] },
      { ok: false, reason: 'protocol' },
    ],
    [
      'anthropic-messages',
      { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'thought' }] },
      { ok: false, reason: 'protocol' },
    ],
    [
      'anthropic-messages',
      { stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '' }] },
      { ok: false, reason: 'protocol' },
    ],
    [
      'responses',
      { status: 'incomplete', output: [{ type: 'reasoning' }] },
      { ok: false, reason: 'protocol' },
    ],
    ['responses', { success: false, error: { code: 401 } }, { ok: false, httpStatus: 401 }],
    [
      'responses',
      { error: { code: 429, message: 'rate limited' } },
      { ok: false, httpStatus: 429 },
    ],
  ]) {
    reply = payload;
    assert.deepEqual(
      await api.testProviderEndpoint(context, {
        protocol,
        baseUrl,
        apiKey: 'key-1',
        model: 'reasoning-model',
      }),
      expected,
      protocol + ': ' + JSON.stringify(payload),
    );
  }
});

test('discovery maps upstream authentication and rate-limit failures distinctly from host permissions', async (t) => {
  const { api } = await fixture(t);
  let status = 200;
  let body = {};
  const server = createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const endpoint = {
    protocol: 'responses',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
  };

  status = 401;
  body = { error: { message: 'bad key' } };
  await assert.rejects(api.discoverProviderCatalog(context, endpoint), {
    code: 'provider_auth_failed',
  });

  status = 403;
  await assert.rejects(api.discoverProviderCatalog(context, endpoint), {
    code: 'provider_auth_failed',
  });

  status = 429;
  await assert.rejects(api.discoverProviderCatalog(context, endpoint), { code: 'rate_limited' });

  status = 200;
  body = { success: false, code: 401, msg: 'invalid key' };
  await assert.rejects(api.discoverProviderCatalog(context, endpoint), {
    code: 'provider_auth_failed',
  });

  body = { success: false, error: { code: 401 } };
  await assert.rejects(api.discoverProviderCatalog(context, endpoint), {
    code: 'provider_auth_failed',
  });

  body = { error: { code: 429, message: 'slow down' } };
  await assert.rejects(api.discoverProviderCatalog(context, endpoint), { code: 'rate_limited' });

  status = 500;
  body = { error: { message: 'upstream error' } };
  await assert.rejects(api.discoverProviderCatalog(context, endpoint), { code: 'unavailable' });
});

for (const action of ['remove child', 'disable', 'rename']) {
  test(action + ' detaches references across pages without touching other models', async (t) => {
    const { api, storage } = await fixture(t);
    const saved = await api.saveConfiguredModelProvider(context, draft);
    const model = { id: 'custom', configurationId: saved.models[0].id };
    await storage.transaction(context, async (tx) => {
      for (let i = 0; i < 105; i++) {
        const id = 'row-' + i;
        const value = { profileId: 'test', model, permission: 'ask' };
        for (const name of ['conversation-runtime-selection', 'goal-runtime-model'])
          await tx.put(name, { id, expectedRevision: null, value });
      }
    });
    const next = await api.saveConfiguredModelProvider(context, {
      ...draft,
      id: saved.id,
      expectedRevision: saved.revision,
      models:
        action === 'remove child'
          ? []
          : [
              {
                ...draft.models[0],
                id: model.configurationId,
                ...(action === 'disable' ? { enabled: false } : { model: 'replacement' }),
              },
            ],
    });
    if (action === 'rename') assert.notEqual(next.models[0].id, model.configurationId);
    await storage.transaction(context, async (tx) => {
      for (let i = 0; i < 105; i++) {
        const id = 'row-' + i;
        assert.equal(await tx.get('goal-runtime-model', id), null);
        assert.deepEqual((await tx.get('conversation-runtime-selection', id)).value, {
          profileId: 'test',
          permission: 'ask',
        });
      }
    });
  });
}

test('transaction failure rolls back all references, and fallback failure cannot leak credentials', async (t) => {
  let rollback = true;
  const order = [];
  const { api, registry, storage, keys } = await fixture(t, {
    async detachConversationModels(tx, ctx, { ids }) {
      assert.equal(ctx.principalId, context.principalId);
      assert.equal(ids.size, 1);
      await tx.delete('agent-runtime-selection', 'default');
      if (rollback) throw Error('rollback');
      return async () => {
        order.push('fallback');
        throw Error('offline');
      };
    },
  });
  const saved = await api.saveConfiguredModelProvider(context, draft);
  const id = saved.models[0].id;
  await storage.transaction(context, async (tx) => {
    await tx.put('agent-runtime-selection', {
      id: 'default',
      expectedRevision: null,
      value: { profileId: 'test', model: { configurationId: id } },
    });
    await tx.put('sidechat-title-settings', {
      id: context.principalId,
      expectedRevision: null,
      value: { model: { configurationId: id } },
    });
  });
  registry.onChanged(async () => {
    order.push(['notify', (await api.configuredModelProviders(context)).length]);
  });
  const remove = () => api.deleteConfiguredModelProvider(context, saved.id, saved.revision);
  await assert.rejects(remove(), /rollback/);
  assert.equal(keys.size, 1);
  assert.deepEqual(order, []);
  await storage.transaction(context, async (tx) => {
    assert.ok(await tx.get('sidechat-title-settings', context.principalId));
    assert.ok(await tx.get('agent-runtime-selection', 'default'));
  });
  rollback = false;
  await remove();
  assert.deepEqual(order, [['notify', 0], 'fallback']);
  assert.equal(keys.size, 0);
});

test('legacy rename and remove use the same detach and post-commit hooks', async (t) => {
  const events = [];
  const { api, registry, keys } = await fixture(t, {
    async detachConversationModels(_tx, _ctx, { ids }) {
      events.push([...ids]);
      return async () => {
        events.push('fallback');
        throw Error('offline');
      };
    },
  });
  const id = randomUUID();
  const legacy = {
    id,
    name: 'legacy',
    model: 'old',
    expectedRevision: null,
    ...draft.endpoints[0],
    apiKey: 'test',
  };
  const first = await api.save(context, legacy);
  registry.onChanged(() => {
    events.push('notify');
  });
  const next = await api.save(context, {
    ...legacy,
    model: 'new',
    expectedRevision: first.revision,
  });
  await api.remove(context, id, next.revision);
  assert.deepEqual(events, [[id], 'notify', 'fallback', [id], 'notify', 'fallback']);
  assert.equal(keys.size, 0);
});

test('one-shot resolution cannot race the deletion pre-check in either direction', async (t) => {
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const { api, registry, secrets } = await fixture(t, {
    async assertModelsUnused() {
      entered.resolve();
      await proceed.promise;
    },
  });
  const saved = await api.saveConfiguredModelProvider(context, draft);
  const [model] = await registry.list(context, target);
  const remove = () => api.deleteConfiguredModelProvider(context, saved.id, saved.revision);
  const resolve = () => registry.resolve(context, target, model, 'chat', 'one-shot');
  const reading = Promise.withResolvers();
  const credential = Promise.withResolvers();
  secrets.read = async () => {
    reading.resolve();
    return credential.promise;
  };
  const pending = resolve();
  await reading.promise;
  await assert.rejects(remove(), { code: 'conflict' });
  credential.resolve('fixture');
  (await pending).release();
  const deletion = remove();
  await entered.promise;
  await assert.rejects(resolve(), { code: 'conflict' });
  proceed.resolve();
  await deletion;
});
