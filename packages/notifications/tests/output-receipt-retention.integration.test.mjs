import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HUMAN_TASK_CREATION_RECEIPTS_COLLECTION as receipts } from '@hi-harness/storage';
import { openSqliteStorage } from '../../../plugins/storage/sqlite/dist/index.js';
import { createOutputService } from '../dist/index.js';

const context = {
  scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
  principalId: 'alice',
  requestId: 'resume',
  traceId: 'resume',
};
const now = Date.parse('2026-12-10T00:00:00.000Z');
const boundary = '2026-12-03T00:00:00.000Z';
const expired = '2026-12-02T23:59:59.999Z';
const origin = { conversationId: 'main', runId: 'run' };

function put(tx, id, fields = {}) {
  return tx.put(receipts, {
    id,
    expectedRevision: null,
    value: { taskId: id, principalId: 'alice', ...origin, createdAt: expired, ...fields },
  });
}

async function fixture(t) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-output-receipts-'));
  const storage = await openSqliteStorage({ dataRoot });
  const state = { time: now, pages: [], errors: [], scheduled: [] };
  const service = createOutputService({
    now() {
      if (state.clockError) throw state.clockError;
      return new Date(state.time);
    },
    onError: (error) => state.errors.push(error),
    schedule: (_ctx, _key, at) => state.scheduled.push(at),
    cancel() {},
    storage: {
      transaction(ctx, run) {
        return storage.transaction(ctx, async (tx) => {
          let fail = false;
          const result = await run({
            ...tx,
            async list(collection, query) {
              const page = await tx.list(collection, query);
              if (collection === receipts) {
                state.pages.push(page.items.length);
                fail = state.pages.length === state.failOnPage;
              }
              return page;
            },
          });
          if (fail) throw new Error('Receipt transaction rolled back');
          return result;
        });
      },
    },
  });
  t.after(async () => {
    await service.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  return {
    service,
    storage,
    state,
    get: (id, ctx = context) => storage.transaction(ctx, (tx) => tx.get(receipts, id)),
  };
}

test('receipt pruning continues past retained pages and leaves output recovery running during cooldown', async (t) => {
  const { service, storage, state, get } = await fixture(t);
  const nextReviewAt = '2026-12-12T00:00:00.000Z';
  await storage.transaction(context, async (tx) => {
    for (let i = 0; i < 5000; i++)
      await put(tx, 'prefix-' + i, i % 2 ? { principalId: 'bob' } : { createdAt: boundary });
    await tx.put('output-requests', {
      id: 'active',
      expectedRevision: null,
      value: {
        requestId: 'active',
        principalId: context.principalId,
        origin,
        input: { reason: 'update', content: { type: 'text', text: 'Reminder' } },
        version: 1,
        notifiedVersion: 1,
        status: 'deferred',
        createdAt: expired,
        nextReviewAt,
        deliveries: [],
      },
    });
    await put(tx, 'tail-active', { noticeRequestId: 'active' });
    await put(tx, 'tail-expired');
  });
  await service.resume(context);
  assert.equal(state.pages.length, 50);
  assert.ok(await get('tail-expired'));
  await service.resume(context);
  assert.equal(await get('tail-expired'), null);
  assert.ok(await get('tail-active'));
  assert.ok(await get('prefix-0'));
  assert.ok(await get('prefix-1'));
  await service.resume(context);
  assert.equal(state.pages.length, 51);
  assert.deepEqual(state.scheduled, [nextReviewAt, nextReviewAt, nextReviewAt]);
  assert.deepEqual(state.errors, []);
});

test('a failed receipt page rolls back and concurrent resumes share one retryable sweep', async (t) => {
  const { service, storage, state, get } = await fixture(t);
  await storage.transaction(context, async (tx) => {
    for (let i = 0; i < 100; i++) await put(tx, 'prefix-' + i, { createdAt: boundary });
    await put(tx, 'tail');
  });
  state.failOnPage = 2;
  await Promise.all([service.resume(context), service.resume(context)]);
  assert.deepEqual(
    state.errors.map((error) => error.message),
    ['Receipt transaction rolled back'],
  );
  assert.ok(await get('tail'));
  await service.resume(context);
  assert.equal(await get('tail'), null);
  assert.deepEqual(state.pages, [100, 1, 1]);
});

test('completed receipt scans are scoped and resume after elapsed time or a clock rollback', async (t) => {
  const { service, storage, state, get } = await fixture(t);
  const bob = { ...context, principalId: 'bob' };
  const other = { ...context, scope: { ...context.scope, agentId: 'other' } };
  await storage.transaction(context, async (tx) => {
    await put(tx, 'boundary', { createdAt: boundary });
    await put(tx, 'bob', { principalId: 'bob' });
  });
  await storage.transaction(other, (tx) => put(tx, 'other'));
  await service.resume(context);
  assert.ok(await get('boundary'));
  assert.ok(await get('bob'));
  await service.resume(bob);
  await service.resume(other);
  assert.equal(await get('bob'), null);
  assert.equal(await get('other', other), null);
  state.time = NaN;
  await service.resume(context);
  assert.equal(state.pages.length, 3);
  state.time = now + 59_999;
  await service.resume(context);
  assert.equal(state.pages.length, 3);
  state.time++;
  await service.resume(context);
  assert.equal(await get('boundary'), null);
  await storage.transaction(context, (tx) => put(tx, 'stale'));
  state.time = now;
  await service.resume(context);
  assert.equal(await get('stale'), null);
  assert.deepEqual(state.errors, []);
});

test('completed scans for empty agents cannot evict a pending receipt cursor', async (t) => {
  const { service, storage, state, get } = await fixture(t);
  await storage.transaction(context, async (tx) => {
    for (let i = 0; i < 5000; i++) await put(tx, 'prefix-' + i, { createdAt: boundary });
    await put(tx, 'tail');
  });
  const emptyAgent = (i) => ({ ...context, scope: { ...context.scope, agentId: 'empty-' + i } });
  await service.resume(context);
  assert.equal(state.pages.length, 50);
  assert.ok(await get('tail'));
  for (let i = 0; i < 256; i++) await service.resume(emptyAgent(i));

  await service.resume(context);
  assert.equal(await get('tail'), null);
  assert.equal(state.pages.length, 50 + 256 + 1);

  // Only the oldest cooldown should have been evicted to keep the cache bounded.
  await service.resume(emptyAgent(1));
  await service.resume(emptyAgent(255));
  assert.equal(state.pages.length, 50 + 256 + 1);
  await service.resume(emptyAgent(0));
  assert.equal(state.pages.length, 50 + 256 + 2);
  assert.deepEqual(state.errors, []);
});

test('a receipt clock error is reported once without interrupting resume or delaying retry', async (t) => {
  const { service, storage, state, get } = await fixture(t);
  await storage.transaction(context, (tx) => put(tx, 'stale'));
  const error = new Error('Clock unavailable');
  state.clockError = error;
  await service.resume(context);
  assert.deepEqual(state.errors, [error]);
  assert.ok(await get('stale'));
  state.clockError = undefined;
  await service.resume(context);
  assert.equal(await get('stale'), null);
  assert.deepEqual(state.errors, [error]);
});
