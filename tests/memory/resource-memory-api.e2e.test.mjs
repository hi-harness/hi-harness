import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { runtimeMemoryConfiguration } from '../../apps/runtime-service/dist/launch/memory-configuration.js';
import { createGatewayClient, createMemoryClient } from '../../packages/client-sdk/dist/index.js';

test('a saved note is recalled with its original evidence after restart and disappears after deletion', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-memory-http-'));
  const token = 'memory-test-account-token-'.repeat(2);
  const config = readConfig(
    { HH_API_TOKEN: token },
    {
      version: 1,
      gateway: { host: '127.0.0.1', port: 0 },
      storage: { dataRoot },
      memory: { enabled: true, graph: { enabled: false } },
    },
  );
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(dataRoot, { recursive: true, force: true });
  });
  async function openMemory() {
    service = await startRuntimeService(config);
    const gateway = createGatewayClient({ baseUrl: service.url, token });
    return createMemoryClient({
      request: (path, method = 'GET', body) => gateway.request(method, path, body),
    });
  }
  const source = '# 本地检索\n\n李明负责向量检索。';
  let memory = await openMemory();
  const saved = await memory.upsert({
    memoryId: 'sample',
    operationId: 'write-one',
    expectedRevision: null,
    content: source,
    format: 'markdown',
    source: { kind: 'document', id: 'handover-note' },
  });
  await service.stop();
  memory = await openMemory();
  const search = { query: '李明', mode: 'keyword' };
  const [match] = (await memory.recall(search)).items;
  assert.equal(match.memoryId, 'sample');
  assert.match(match.content, /李明负责向量检索/);
  assert.equal(match.content, source.slice(match.sourceSpan.start, match.sourceSpan.end));
  await memory.remove({
    memoryId: 'sample',
    expectedRevision: saved.revision,
    operationId: 'delete-one',
  });
  assert.deepEqual((await memory.recall(search)).items, []);
});

test(
  'a running Runtime switches embedding modes and rebuilds the vector index',
  { timeout: 15_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-embedding-switch-'));
    const requestStarted = Promise.withResolvers();
    const releaseRequest = Promise.withResolvers();
    const providers = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { model, input } = JSON.parse(Buffer.concat(chunks));
      if (input.some((text) => text.includes('hold this recall'))) {
        requestStarted.resolve();
        await releaseRequest.promise;
      }
      const vector = model === 'first-model' ? [1, 0] : [0, 0, 1];
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          data: input.map((_, index) => ({ embedding: vector, index })),
        }),
      );
    });
    await new Promise((resolve) => providers.listen(0, '127.0.0.1', resolve));
    let service;
    let settings;
    t.after(async () => {
      releaseRequest.resolve();
      await settings?.close();
      await service?.stop();
      providers.closeAllConnections();
      await new Promise((resolve) => providers.close(resolve));
      await rm(directory, { recursive: true, force: true });
    });

    const endpoint = 'http://127.0.0.1:' + providers.address().port + '/embeddings';
    const token = 'embedding-switch-test-account-token';
    const model = {
      provider: 'openai-compatible',
      model: 'first-model',
      endpoint,
      dimensions: 2,
      maxInputTokens: 512,
    };
    settings = await runtimeMemoryConfiguration(
      {
        enabled: true,
        embedding: model,
        graph: { enabled: false },
      },
      directory,
    );
    service = await startRuntimeService(
      readConfig(
        { HH_API_TOKEN: token },
        {
          version: 1,
          gateway: { host: '127.0.0.1', port: 0 },
          storage: { dataRoot: directory },
          memory: settings.memory,
        },
      ),
      {
        embeddingTransport: settings.transport,
        embeddingSettings: settings.settings,
        registerEmbeddingActivation: settings.setActivationHandler,
      },
    );
    const gateway = createGatewayClient({ baseUrl: service.url, token });
    const memory = createMemoryClient({
      request: (path, method = 'GET', body) => gateway.request(method, path, body),
    });
    async function waitForIndex() {
      for (let attempt = 0; attempt < 100; attempt++) {
        const status = await memory.status();
        if (status.embedding.state === 'ready') return status.embedding;
        assert.notEqual(status.embedding.state, 'failed');
        await delay(40);
      }
      assert.fail('vector index did not become ready');
    }
    await memory.upsert({
      memoryId: 'switch-note',
      operationId: 'write-before-switch',
      expectedRevision: null,
      content: 'The Cedarviolet checklist is R17.',
      format: 'markdown',
      source: { kind: 'document', id: 'switch-note' },
    });
    const before = await waitForIndex();
    const pending = memory.recall({ query: 'hold this recall', mode: 'vector' });
    await Promise.race([
      requestStarted.promise,
      pending.then(() => assert.fail('recall completed before the test provider received it')),
    ]);
    const keyword = await memory.setEmbeddingSettings({ mode: 'keyword' });
    assert.equal(keyword.active, 'keyword');
    assert.equal(keyword.restartRequired, false);
    assert.equal((await memory.status()).embedding.state, 'disabled');
    assert.equal(
      (await memory.recall({ query: 'Cedarviolet', mode: 'keyword' })).items[0].memoryId,
      'switch-note',
    );
    releaseRequest.resolve();
    assert.equal((await pending).items[0].memoryId, 'switch-note');

    const next = await memory.setEmbeddingSettings({
      mode: 'custom',
      consent: true,
      model: 'second-model',
      endpoint,
      dimensions: 3,
    });
    assert.equal(next.active, 'custom');
    assert.equal(next.activeModel, 'second-model');
    assert.equal(next.restartRequired, false);
    const after = await waitForIndex();
    assert.equal(after.dimensions, 3);
    assert.notEqual(after.indexVersion, before.indexVersion);
    const recalled = await memory.recall({ query: 'Checklist', mode: 'vector' });
    assert.equal(recalled.items[0].memoryId, 'switch-note');
  },
);
