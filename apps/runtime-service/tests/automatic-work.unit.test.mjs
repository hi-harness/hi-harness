import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAutomaticWorkService } from '../dist/bootstrap/automatic-work.js';

const collection = 'automatic-work';

function context(agentId) {
  return {
    scope: { tenantId: 't', accountId: 'a', agentId },
    principalId: 'a',
    requestId: 'r',
    traceId: 'r',
  };
}

// Storage fixture with the same per-agent keying as the product store: rows live under
// [tenantId, accountId, agentId, collection, id], so a switch saved for one agent cannot be
// read back for another. accountTransaction is deliberately absent-proof: reaching it means
// the switch went account-wide again.
function createStorage() {
  const rows = new Map();
  const rowKey = (ctx, id) =>
    JSON.stringify([ctx.scope.tenantId, ctx.scope.accountId, ctx.scope.agentId, collection, id]);
  const tx = (ctx) => ({
    async get(name, id) {
      assert.equal(name, collection);
      const row = rows.get(rowKey(ctx, id));
      return row && { id, revision: row.revision, value: structuredClone(row.value) };
    },
    async put(name, record) {
      assert.equal(name, collection);
      const current = rows.get(rowKey(ctx, record.id));
      assert.equal(record.expectedRevision, current?.revision ?? null, 'revision conflict');
      rows.set(rowKey(ctx, record.id), {
        revision: (current?.revision ?? 0) + 1,
        value: structuredClone(record.value),
      });
    },
  });
  return {
    rows,
    async transaction(ctx, operation) {
      assert.ok(ctx.scope.agentId, 'agent scope is required');
      return operation(tx(ctx));
    },
    async accountTransaction() {
      throw new Error('the automatic work switch must stay in the agent data scope');
    },
  };
}

test('pausing one agent leaves the other agents on the account running', async () => {
  const storage = createStorage();
  const service = createAutomaticWorkService({ storage, now: () => 1_700_000_000_000 });
  const first = context('first');
  const second = context('second');

  assert.deepEqual(await service.snapshot(first), { paused: false, changedAt: null });
  assert.deepEqual(await service.snapshot(second), { paused: false, changedAt: null });

  assert.deepEqual(await service.update(first, { paused: true }), {
    paused: true,
    changedAt: new Date(1_700_000_000_000).toISOString(),
  });

  assert.equal(await service.paused(first), true);
  assert.equal(await service.paused(second), false);
  assert.deepEqual(await service.snapshot(second), { paused: false, changedAt: null });
  assert.equal(storage.rows.size, 1);
});

test('resuming keeps the last change time only when the state actually changes', async () => {
  const storage = createStorage();
  let clock = 1_700_000_000_000;
  const service = createAutomaticWorkService({ storage, now: () => clock });
  const first = context('first');

  await service.update(first, { paused: true });
  clock += 1_000;
  assert.deepEqual(await service.update(first, { paused: true }), {
    paused: true,
    changedAt: new Date(1_700_000_000_000).toISOString(),
  });

  clock += 1_000;
  assert.deepEqual(await service.update(first, { paused: false }), {
    paused: false,
    changedAt: new Date(1_700_000_002_000).toISOString(),
  });
  assert.equal(await service.paused(first), false);
});

test('the switch rejects a request without a paused flag and demands an agent scope', async () => {
  const storage = createStorage();
  const service = createAutomaticWorkService({ storage });

  await assert.rejects(service.update(context('first'), {}), { code: 'invalid_request' });
  await assert.rejects(
    service.snapshot({ ...context('first'), scope: { tenantId: 't', accountId: 'a' } }),
  );
});
