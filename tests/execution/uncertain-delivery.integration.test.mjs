import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import {
  createEventService,
  createEventDecisionService,
} from '../../packages/events/dist/index.js';

const context = {
  scope: { tenantId: 'test', accountId: 'a', agentId: 'default' },
  principalId: 'user',
  requestId: 'r',
  traceId: 't',
};
const snapshot = {
  routing_rules: ['goal_session', 'main_session'].map((type) => ({
    target: { type, id: type },
    description: 'Delivery contract test',
    progress: '',
    todo: [],
  })),
  subscriptions: { subscribed: [], available: [] },
  user_profile: '',
};
const provider = {
  evaluate: async ({ questions }) =>
    Object.fromEntries(questions.map(({ id }, i) => [id, i ? 'record' : 'do'])),
};
const source = {
  request_id: 'source-1',
  timestamp: '2026-10-31T10:00:00+08:00',
  client: { os: 'macos', app: 'test', detail: {} },
  body: { text: 'Synthetic source event' },
};
async function setup(t, decisionProvider = provider) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), 'hh-delivery-'));
  let storage = await openSqliteStorage({ dataRoot: directory });
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    service(receiver) {
      return createEventService({
        storage,
        decision: createEventDecisionService(decisionProvider),
        snapshot: async () => snapshot,
        ...(receiver ? { receiver } : {}),
      });
    },
    async reopen() {
      await storage.close();
      storage = await openSqliteStorage({ dataRoot: directory });
    },
  };
}

test('lost receipt remains pending; explicit concurrent retry uses unchanged batch and accepts duplicate receipt', async (t) => {
  const db = await setup(t);
  const batches = [];
  const service = db.service({
    async accept(_context, delivery) {
      batches.push(delivery);
      if (batches.length === 1) throw new Error('private downstream failure');
      return { batch_id: delivery.deliveryId, status: 'duplicate' };
    },
  });
  const { eventId } = await service.ingest(context, source);
  await service.processPending(context);
  t.mock.timers.tick(5000);
  await service.processDeliveries(context);
  assert.deepEqual((await service.get(context, eventId)).delivery, {
    status: 'pending',
    reason: 'receipt_unconfirmed',
  });
  await service.processDeliveries(context);
  assert.equal(batches.length, 1);
  await Promise.all([service.deliver(context, eventId), service.deliver(context, eventId)]);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0], batches[1]);
  assert.equal((await service.get(context, eventId)).delivery.receipt.status, 'duplicate');
  assert.doesNotMatch(
    JSON.stringify(await service.get(context, eventId)),
    /private downstream failure/,
  );
});
