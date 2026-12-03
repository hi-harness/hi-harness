import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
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
