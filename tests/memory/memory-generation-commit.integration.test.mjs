import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createMemoryService } from '../../packages/memory/dist/generation.js';
import {
  createMemoryGenerationStore,
  createMemoryProcessingStore,
} from '../../packages/storage/dist/intelligence-storage.js';

const fixture = JSON.parse(
  await readFile(new URL('../fixtures/memory/input.json', import.meta.url), 'utf8'),
);
const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'agent' },
  principalId: 'p',
  requestId: 'r',
  traceId: 'r',
};
const config = { model: 'fixture', contextWindow: 128000 };
const candidate = {
  key: 'candidate',
  type: 'observation',
  title: '评审取消',
  content: '原定 2026-11-13 15:00 的评审取消。',
  evidence: [{ sourceId: 'event:meeting', quote: '原定明天下午三点的评审取消。' }],
  certainty: 'reported',
  applicability: 'user',
  originalTime: '明天下午三点',
  occurredAt: null,
  validFrom: null,
  validTo: null,
  uncertainty: null,
};
async function database(t) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-memory-'));
  const storage = await openSqliteStorage({ dataRoot });
  t.after(async () => {
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  return storage;
}

test('invalid citations never commit a processed batch and corrected rerun succeeds', async (t) => {
  const storage = await database(t);
  let answer = {
    supersede: [],
    conflicts: [],
    promote: [],
    memories: [{ ...candidate, evidence: [{ sourceId: 'event:meeting', quote: '伪造原文' }] }],
  };
  const service = createMemoryService(storage, {
    ...config,
    generate: async (_context, request) => ({
      output: request.adjudication
        ? {
            decision: 'keep',
            importance: {
              relevance: 35,
              usefulness: 30,
              reason: '确定性端口评分夹具。',
            },
            previousId: null,
            conflictMemoryIds: [],
            mergedExperience: null,
            reason: '具体取消事实。',
          }
        : answer,
    }),
  });
  await assert.rejects(service.generate(context, fixture), /memory_invalid_evidence/);
  assert.equal((await service.search(context, { limit: 10 })).items.length, 0);
  answer = { memories: [candidate], supersede: [], conflicts: [], promote: [] };
  assert.equal((await service.generate(context, fixture)).created, 1);
});

test('partial batch failure preserves committed work and retries only the missing batch', async (t) => {
  const storage = await database(t);
  const input = structuredClone(fixture);
  input.sessions = [];
  input.events[0].text = '时间2026-11-12，待确认。'.repeat(14000);
  let calls = 0;
  let fail = true;
  const service = createMemoryService(storage, {
    ...config,
    generate: async () => {
      calls++;
      if (fail && calls === 2) throw new Error('model_unavailable');
      return { output: { memories: [], supersede: [], conflicts: [], promote: [] } };
    },
  });
  await assert.rejects(service.generate(context, input), /model_unavailable/);
  fail = false;
  const result = await service.generate(context, input);
  assert.equal(result.reused, 1);
  assert.equal(calls, result.batches + 1);
  assert.equal(result.created, 0);
});

test('generation commits a receipt once and memory progress rejects stale reservations', async (t) => {
  const storage = await database(t);
  const generation = createMemoryGenerationStore(storage);
  await assert.rejects(
    generation.commitGenerated(context, 'batch', async (tx) => {
      await tx.put('memory-state', { id: 'current', expectedRevision: null, value: { count: 1 } });
      throw Error('generation write failed');
    }),
    /generation write failed/,
  );
  assert.equal(await generation.hasGenerated(context, 'batch'), false);
  assert.equal(await generation.read(context, (tx) => tx.get('memory-state', 'current')), null);
  assert.equal(
    await generation.commitGenerated(context, 'batch', async (tx) => {
      await tx.put('memory-state', { id: 'current', expectedRevision: null, value: { count: 1 } });
      return { result: 1, receipt: { source: 'event' } };
    }),
    1,
  );
  assert.equal(
    await generation.commitGenerated(context, 'batch', () => assert.fail('reapplied batch')),
    null,
  );

  const processing = createMemoryProcessingStore(storage);
  const event = {
    eventId: 'event',
    received: { event: {}, receive_timestamp: new Date().toISOString() },
  };
  await processing.transaction(context, async (tx) => {
    assert.equal(await tx.admit(event), true);
    assert.equal(await tx.admit(event), false);
    await tx.saveProgress({ cursor: 'start' }, null);
  });
  const pending = () => processing.transaction(context, (tx) => tx.pending({ limit: 10 }));
  const original = (await pending()).items;
  const reserved = await processing.transaction(context, (tx) =>
    tx.reserve(original, { id: 'batch', retryAt: 1 }),
  );
  assert.equal(await processing.transaction(context, (tx) => tx.acknowledge(original)), 0);
  await processing.transaction(context, async (tx) => {
    const progress = await tx.progress();
    await tx.saveProgress({ cursor: 'complete' }, progress.revision);
    assert.equal(await tx.acknowledge(reserved), 1);
  });
  assert.deepEqual((await pending()).items, []);
  assert.deepEqual((await processing.transaction(context, (tx) => tx.progress())).value, {
    cursor: 'complete',
  });
});
