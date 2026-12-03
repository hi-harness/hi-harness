import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSqliteStorage } from '../../packages/storage/dist/index.js';
import {
  createEventService,
  createEventDecisionService,
} from '../../packages/events/dist/index.js';

const context = {
  scope: { tenantId: 'local', accountId: 'test', agentId: 'default' },
  principalId: 'user',
  requestId: 'r',
  traceId: 't',
};
const foreign = { ...context, scope: { ...context.scope, accountId: 'other', agentId: 'default' } };
const fixture = JSON.parse(
  await readFile(new URL('../fixtures/decision/input.json', import.meta.url), 'utf8'),
);
const { batch_id: _batch, events: sampleEvents, ...snapshot } = fixture;
const event = sampleEvents[0].event;
const { target: _target, ...untargeted } = event;

async function database(t) {
  const directory = await mkdtemp(join(tmpdir(), 'hh-ingestion-'));
  const options = { dataRoot: directory };
  let storage = await openSqliteStorage(options);
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    get storage() {
      return storage;
    },
    async reopen() {
      await storage.close();
      storage = await openSqliteStorage(options);
      return storage;
    },
  };
}
const decision = (evaluate) => createEventDecisionService({ evaluate });
const recordAll = async (ctx) => Object.fromEntries(ctx.questions.map(({ id }) => [id, 'record']));

test('ingestion acknowledges durable data without waiting for Decision; restart resumes it', async (t) => {
  const db = await database(t);
  let calls = 0;
  let service = createEventService({
    storage: db.storage,
    decision: decision(async (ctx) => {
      calls++;
      return recordAll(ctx);
    }),
    snapshot: async () => snapshot,
  });
  const receipt = await service.ingest(context, event);
  assert.equal(receipt.status, 'persisted');
  assert.equal(calls, 0);
  service = createEventService({
    storage: await db.reopen(),
    decision: decision(recordAll),
    snapshot: async () => snapshot,
  });
  assert.equal((await service.ingest(context, event)).status, 'duplicate');
  await service.processPending(context);
  const saved = await service.get(context, receipt.eventId);
  assert.equal(saved.evaluation.status, 'decided');
  const batch = await service.getBatch(context, saved.evaluation.batchId);
  assert.deepEqual(batch.input.events[0].event, event);
  assert.equal(batch.result.events[0].receive_timestamp, saved.received.receive_timestamp);
  assert.ok(saved.evaluation.decisions.every((entry) => entry.tag === 'record'));
  assert.equal('batch' in saved.evaluation, false);
  assert.equal(await service.getBatch(foreign, saved.evaluation.batchId), null);
  assert.equal(await service.get(foreign, receipt.eventId), null);
});

test('independent user-memory record is persisted and queued atomically without waking a target', async (t) => {
  const db = await database(t);
  let memoryWrites = 0;
  const service = createEventService({
    storage: db.storage,
    snapshot: async () => ({
      ...snapshot,
      memory_profile: 'USER.md：负责研发质量；企业职责：平台研发。',
    }),
    decision: decision(async (ctx) => {
      assert.ok(ctx.questions.length <= 3);
      return Object.fromEntries([
        ...ctx.questions.map(({ id }) => [id, 'record']),
        ...(ctx.memoryQuestions ?? []).map(({ id }) => [id, 'record']),
      ]);
    }),
    onDecided: async (tx, record) => {
      assert.equal(record.memoryDecision.tag, 'record');
      assert.ok(record.evaluation.decisions.every((d) => d.tag === 'trash'));
      await tx.put('test-memory-admission', {
        id: record.eventId,
        expectedRevision: null,
        value: record,
      });
      memoryWrites++;
    },
    receiver: {
      accept: async () => {
        throw new Error('record must not wake a conversation');
      },
    },
  });
  const receipt = await service.ingest(context, { ...untargeted, request_id: 'user-memory-only' });
  await service.processPending(context);
  await service.processDeliveries(context);
  const event = await service.get(context, receipt.eventId);
  assert.equal(event.evaluation.status, 'decided');
  assert.equal(event.memoryDecision.tag, 'record');
  assert.equal(event.delivery, undefined);
  assert.equal(memoryWrites, 1);
  const batch = await service.getBatch(context, event.evaluation.batchId);
  assert.deepEqual(batch.result.memory_decisions, [
    { request_id: 'user-memory-only', tag: 'record' },
  ]);
  assert.ok(
    await db.storage.transaction(context, (tx) => tx.get('test-memory-admission', event.eventId)),
  );
});
