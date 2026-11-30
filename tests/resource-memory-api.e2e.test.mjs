import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig, startRuntimeService } from '../apps/runtime-service/dist/index.js';
import { createGatewayClient, createMemoryClient } from '../packages/client-sdk/dist/index.js';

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

test('runtime reports why a graph job is waiting and resumes the original job', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-memory-admission-'));
  let requests = 0;
  const graphModel = createServer((request, response) => {
    requests++;
    request.resume();
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ entities: [], facts: [] }) } }],
      }),
    );
  });
  let service;
  t.after(async () => {
    await service?.stop();
    await new Promise((resolve) => graphModel.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  });
  await new Promise((resolve) => graphModel.listen(0, '127.0.0.1', resolve));
  const token = 'memory-admission-test-token';
  service = await startRuntimeService(
    readConfig(
      { HH_API_TOKEN: token },
      {
        version: 1,
        gateway: { host: '127.0.0.1', port: 0 },
        storage: { dataRoot },
        memory: {
          enabled: true,
          graph: {
            enabled: true,
            llm: {
              provider: 'openai-compatible',
              endpoint: 'http://127.0.0.1:' + graphModel.address().port + '/completions',
              model: 'fixture',
            },
          },
        },
      },
    ),
    { deferEventQueueIndexes: true },
  );
  const gateway = createGatewayClient({ baseUrl: service.url, token });
  await gateway.request('POST', '/v1/background-budget', { limit: null });
  const memory = createMemoryClient({
    request: (path, method = 'GET', body) => gateway.request(method, path, body),
  });
  const saved = await memory.upsert({
    memoryId: 'sample',
    operationId: 'graph-admission',
    expectedRevision: null,
    content: 'An isolated memory to index.',
    format: 'text',
    source: { kind: 'document', id: 'isolated-note' },
  });
  async function expectReason(reason) {
    await t.waitFor(async () => {
      const { graph } = (await memory.get(saved.memoryId)).index;
      assert.equal(graph.state, 'pending');
      assert.equal(graph.reason, reason);
    });
    assert.equal(requests, 0);
  }
  await expectReason('storage_upgrade_pending');
  assert.equal((await gateway.request('GET', '/v1/background-budget')).pausedThisCycle, false);

  const prepare = DatabaseSync.prototype.prepare;
  const failure = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('AS totalTokens FROM model_usage') && sql.includes('source=?'))
      throw new Error('fixture budget ledger unavailable');
    return prepare.call(this, sql);
  });
  await gateway.request('POST', '/v1/conversations/storage-version', { version: 'auto' });
  // Waking the existing worker exercises the same durable job without a real-time retry delay.
  await memory.setGraphEnabled({ enabled: true });
  await expectReason('background_budget_unavailable');

  failure.mock.restore();
  await memory.setGraphEnabled({ enabled: true });
  await t.waitFor(async () => {
    const result = await memory.get(saved.memoryId);
    assert.equal(result.revision, saved.revision);
    assert.equal(result.index.graph.state, 'ready');
    assert.equal(result.index.graph.reason, undefined);
  });
  assert.equal(requests, 1);
});
