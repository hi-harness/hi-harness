import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatClient, createGatewayClient } from '@hi-harness/client-sdk';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createRuntimeHost,
  createRuntimeModelSettings,
} from '../../packages/runtime/dist/index.js';
import { startGateway, isDirectAccessRouteAllowed } from '../../packages/gateway/dist/server.js';

test('the SDK and Gateway preserve flat settings alongside provider CRUD, scoped policy and admin-only probes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-model-gateway-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const settings = createRuntimeModelSettings({ storage, providers: [] });
  const runtimes = createRuntimeHost({ storage }, [
    { profileId: 'chat', hostId: 'local', kind: 'pi', modelProtocols: ['responses'] },
  ]);
  const token = randomUUID();
  const context = {
    principalId: 'owner',
    scope: { tenantId: 'test', accountId: 'owner', agentId: 'pa' },
    requestId: 'r',
    traceId: 't',
  };
  let canManage = false;
  const server = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      context,
      token,
      runtimes,
      models: settings.api,
      harnessInstallations: { canManage: async () => canManage },
    },
  );
  t.after(async () => {
    await server.close();
    await runtimes.close();
    await settings.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const client = createGatewayClient({ baseUrl: server.url, token });
  const chat = createChatClient({
    request: (url, method = 'GET', body) => client.request(method, url, body),
  });
  const presets = await chat.modelProviderPresets();
  assert.ok(presets.some((p) => p.id === 'openai'));
  const saved = await chat.saveConfiguredModelProvider({
    name: 'Example',
    expectedRevision: null,
    endpoints: [{ protocol: 'responses', baseUrl: 'https://example.org/v1' }],
    models: [{ model: 'example', name: 'Example' }],
  });
  assert.deepEqual(await chat.modelConfigurations(), []);
  assert.deepEqual(await chat.configuredModelProviders(), [saved]);
  const ref = { providerConfigId: saved.id, protocol: 'responses' };
  await assert.rejects(chat.discoverProviderCatalog(ref), { status: 403 });
  await assert.rejects(chat.testProviderEndpoint({ ...ref, model: 'example' }), { status: 403 });
  const [policy] = await chat.runtimeModelPolicies();
  assert.deepEqual(policy, {
    profileId: 'chat',
    revision: 0,
    mode: 'coexist',
    lockedByHost: false,
  });
  const changed = await chat.saveRuntimeModelPolicy({
    profileId: policy.profileId,
    expectedRevision: policy.revision,
    mode: 'native-only',
  });
  assert.equal(changed.mode, 'native-only');
  assert.deepEqual(await chat.runtimeModelPolicies(), [changed]);
  await assert.rejects(
    chat.saveRuntimeModelPolicy({
      profileId: policy.profileId,
      expectedRevision: 0,
      mode: 'coexist',
    }),
    { status: 409 },
  );
  await chat.deleteConfiguredModelProvider(saved.id, saved.revision);
  assert.deepEqual(await chat.configuredModelProviders(), []);
  canManage = true;
  let catalogStatus = 200;
  let catalogBody = { data: [{ id: 'example', context_length: 32768 }] };
  const catalog = createServer((_req, res) => {
    res.writeHead(catalogStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(catalogBody));
  });
  await new Promise((resolve) => catalog.listen(0, '127.0.0.1', resolve));
  t.after(() => catalog.close());
  const endpoint = {
    protocol: 'responses',
    baseUrl: 'http://127.0.0.1:' + catalog.address().port + '/v1',
  };
  catalogStatus = 401;
  catalogBody = { error: { message: 'bad key' } };
  await assert.rejects(chat.discoverProviderCatalog(endpoint), {
    status: 502,
    code: 'provider_auth_failed',
  });
  catalogStatus = 429;
  catalogBody = { error: { message: 'rate limited' } };
  await assert.rejects(chat.discoverProviderCatalog(endpoint), {
    status: 429,
    code: 'rate_limited',
  });
  catalogStatus = 200;
  catalogBody = { success: false, error: { code: 401 } };
  await assert.rejects(chat.discoverProviderCatalog(endpoint), {
    status: 502,
    code: 'provider_auth_failed',
  });
  catalogStatus = 500;
  catalogBody = { error: { message: 'upstream failed' } };
  await assert.rejects(chat.discoverProviderCatalog(endpoint), {
    status: 503,
    code: 'unavailable',
  });
  catalogStatus = 200;
  catalogBody = { data: [{ id: 'example', context_length: 32768 }] };
  const { discoveryToken } = await chat.discoverProviderCatalog(endpoint);
  assert.ok(discoveryToken);
  const discovered = await chat.saveConfiguredModelProvider({
    name: 'Discovered',
    expectedRevision: null,
    endpoints: [endpoint],
    discoveryTokens: [discoveryToken],
    models: [{ model: 'example', name: 'Example' }],
  });
  assert.equal(discovered.models[0].resolvedMetadata.contextWindow, 32768);
  assert.equal(discovered.models[0].resolvedMetadata.sources.contextWindow, 'live-catalog');
  assert.equal('discoveryCredentialByEndpoint' in discovered, false);
  for (const path of [
    '/v1/runtime-model-policies',
    '/v1/configured-model-providers',
    '/v1/model-provider-presets',
  ])
    for (const method of ['GET', 'POST'])
      assert.equal(isDirectAccessRouteAllowed(method, path), false);
});
