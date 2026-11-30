import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig, startRuntimeService } from '../apps/runtime-service/dist/index.js';
import { createGatewayClient, createMemoryClient } from '../packages/client-sdk/dist/index.js';
import { configureLogging, resetLogging } from '../packages/observability/dist/index.js';
import { openMemorySqlite } from './support/memory-sqlite.mjs';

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
    resetLogging();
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
  const logs = [];
  configureLogging({
    level: 'info',
    sink(line) {
      if (line.includes('[background-work]'))
        logs.push(JSON.parse(line.slice(line.indexOf('[{') + 1, -1)));
    },
  });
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
  const jobId = logs[0]?.taskId;
  assert.equal(typeof jobId, 'string');
  const task = { taskType: 'graph', taskId: jobId };
  assert.deepEqual(logs, [
    {
      ...task,
      event: 'background_work.blocked',
      reason: 'storage_upgrade_pending',
    },
    {
      ...task,
      event: 'background_work.blocked',
      reason: 'background_budget_unavailable',
      previousReason: 'storage_upgrade_pending',
    },
    {
      ...task,
      event: 'background_work.admitted',
      previousReason: 'background_budget_unavailable',
    },
  ]);
});

test('an admitted graph batch recovers without the previous budget pause', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-memory-recover-admission-'));
  const storage = await openMemorySqlite({ dataRoot });
  t.after(async () => {
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const { memory } = storage;
  const scope = { tenantId: 't', accountId: 'a', agentId: 'default' };
  const ctx = { scope, principalId: 'account', requestId: 'request', traceId: 'trace' };
  const profile = 'graph-fixture';
  const reason = 'background_budget_exhausted';
  const content = 'An isolated note.';
  for (const id of ['one', 'two'])
    await memory.upsert(ctx, {
      memoryId: id,
      operationId: id,
      expectedRevision: null,
      requestHash: id,
      contentHash: id,
      document: { content },
      chunks: [
        {
          chunkId: id,
          content,
          sourceSpan: { start: 0, end: content.length },
          headingPath: [],
          searchText: content,
        },
      ],
      keywordVersion: 'fixture',
      vectorProfile: null,
      graphProfile: profile,
    });

  const first = await memory.claimJob('graph', profile);
  const initial = [first, ...(await memory.claimGraphBatch(first, 1, 1000))];
  assert.equal(initial.length, 2);
  for (const job of initial) assert.equal(await memory.deferJob(job, reason), true);

  const anchor = await memory.claimJob('graph', profile);
  const admitted = [anchor, ...(await memory.claimGraphBatch(anchor, 1, 1000))];
  assert.equal(admitted.length, 2);
  for (const job of admitted) {
    assert.equal(job.backgroundPauseReason, reason);
    const stale = initial.find((previous) => previous.jobId === job.jobId);
    assert.equal(
      await memory.clearBackgroundPause({ ...job, claimToken: stale.claimToken }),
      false,
    );
    assert.equal((await memory.get(scope, job.memoryId)).index.graph.reason, reason);
    assert.equal(await memory.clearBackgroundPause(job), true);
    assert.equal(await memory.clearBackgroundPause(job), false);
    const { graph } = (await memory.get(scope, job.memoryId)).index;
    assert.equal(graph.state, 'processing');
    assert.equal(graph.reason, undefined);
  }

  await memory.recoverJobs();
  const recoveredAnchor = await memory.claimJob('graph', profile);
  const recovered = [recoveredAnchor, ...(await memory.claimGraphBatch(recoveredAnchor, 1, 1000))];
  assert.deepEqual(
    new Set(recovered.map((job) => job.jobId)),
    new Set(admitted.map((job) => job.jobId)),
  );
  for (const job of recovered) assert.equal(job.backgroundPauseReason, undefined);
});
