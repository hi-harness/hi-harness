import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createGatewayClient } from '../../packages/client-sdk/dist/index.js';

test('a saved custom model reappears only in its owner’s settings after restarting hi harness', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-account-model-'));
  const accounts = ['alice', 'bob'].map((accountId) => ({
    accountId,
    tenantId: 'default',
    token: randomUUID(),
  }));
  const config = readConfig(
    {},
    { version: 1, storage: { dataRoot: root }, gateway: { port: 0 }, accounts },
  );
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(root, { recursive: true, force: true });
  });
  service = await startRuntimeService(config);
  const client = ({ token }) => createGatewayClient({ baseUrl: service.url, token });
  const id = randomUUID();
  const route = '/v1/model-configurations';
  const apiKey = 'synthetic-model-credential';
  await client(accounts[0]).request('POST', route, {
    id,
    expectedRevision: null,
    name: 'Team assistant',
    model: 'my-model',
    protocol: 'responses',
    baseUrl: 'https://model.example.test/v1',
    apiKey,
  });
  await service.stop();
  service = await startRuntimeService(config);
  const listing = await client(accounts[0]).request('GET', route);
  assert.deepEqual(
    listing.map(({ id, name, hasApiKey }) => ({ id, name, hasApiKey })),
    [{ id, name: 'Team assistant', hasApiKey: true }],
  );
  assert.ok(!JSON.stringify(listing).includes(apiKey));
  assert.deepEqual(await client(accounts[1]).request('GET', route), []);
});
