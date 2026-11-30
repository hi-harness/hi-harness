import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../packages/storage/dist/index.js';
import { createEventService } from '../packages/events/dist/index.js';
import { createSchedulerService } from '../packages/scheduler/dist/index.js';

const context = {
  scope: { tenantId: 'scheduler', accountId: 'owner', agentId: 'default' },
  principalId: 'owner',
  requestId: 'test',
  traceId: 'test',
};
const source = { conversationId: 'main' };
const fields = {
  source,
  timezone: 'UTC',
  instruction: 'Original instruction',
  missedFirePolicy: 'once',
  rule: { kind: 'interval', seconds: 10 },
};
async function fixture(t, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'hh-scheduler-delivery-'));
  const storage = await openSqliteStorage({ dataRoot: directory });
  const events = createEventService({ storage });
  const deliveries = [];
  const reads = { timing: 0, full: 0, list: 0 };
  let now = Date.parse('2026-11-01T00:00:00Z');
  const counted = {
    accountTransaction: storage.accountTransaction,
    transaction: (ctx, operation) =>
      storage.transaction(ctx, (tx) =>
        operation({
          ...tx,
          get: (...args) => {
            if (args[0] === 'schedules') reads.full++;
            return tx.get(...args);
          },
          list: (...args) => {
            if (args[0] === 'schedules') reads.list++;
            return tx.list(...args);
          },
          listScheduleTiming: (...args) => {
            reads.timing++;
            return tx.listScheduleTiming(...args);
          },
        }),
      ),
  };
  const instances = [];
  function make(overrides = {}) {
    const service = createSchedulerService({
      storage: counted,
      ingest: events.ingest,
      hasEventRequest: events.hasRequest,
      now: () => now,
      resolveSourceTarget: async (_ctx, origin) =>
        origin.goalId
          ? { type: 'goal_session', id: `session:${origin.goalId}` }
          : { type: 'main_session', id: origin.conversationId },
      dispatch: async (_ctx, delivery) => {
        deliveries.push(delivery);
        return 'accepted';
      },
      ...extra,
      ...overrides,
    });
    instances.push(service);
    return service;
  }
  t.after(async () => {
    for (const instance of instances) await instance.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const scheduler = make();
  return {
    storage,
    scheduler,
    events,
    deliveries,
    reads,
    make,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('unknown delivery freezes target, policy, version and body across edit and restart', async (t) => {
  const attempts = [];
  const f = await fixture(t, {
    dispatch: async (_ctx, delivery) => {
      attempts.push(delivery);
      throw Error('lost receipt');
    },
  });
  const plan = await f.scheduler.create(context, {
    ...fields,
    operationId: 'unknown',
    sessionPolicy: 'fresh',
    rule: { kind: 'once', at: new Date(f.now() + 1000).toISOString() },
  });
  f.advance(1000);
  await assert.rejects(f.scheduler.processDue(context), /lost receipt/);
  const edited = await f.scheduler.update(context, plan.scheduleId, plan.version, {
    instruction: 'Replacement',
    target: { type: 'main_session', id: 'elsewhere' },
    sessionPolicy: 'reuse',
  });
  assert.equal('pending' in edited, false);
  await f.scheduler.close();
  const restarted = f.make({
    dispatch: async (_ctx, delivery) => {
      attempts.push(delivery);
      return 'accepted';
    },
  });
  f.advance(1000);
  await restarted.processDue(context);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal((await restarted.get(context, plan.scheduleId)).state, 'completed');
  assert.equal((await restarted.get(context, plan.scheduleId)).instruction, 'Replacement');
});

test('deferred Goal parks without reads and only matching wake resumes it; expiry skips one occurrence', async (t) => {
  let paused = true;
  let calls = 0;
  const f = await fixture(t, {
    dispatch: async () => {
      calls++;
      return paused ? 'deferred' : 'accepted';
    },
  });
  const target = { type: 'goal_session', id: 'goal-session' };
  const plan = await f.scheduler.create(context, {
    ...fields,
    operationId: 'parked',
    target,
    startWindowSeconds: 2,
  });
  f.advance(10_000);
  await f.scheduler.processDue(context);
  const before = { ...f.reads };
  f.advance(5000);
  await f.scheduler.processDue(context);
  await f.scheduler.resume(context, { ...target, id: 'different' });
  await f.scheduler.processDue(context);
  assert.deepEqual(f.reads, before);
  paused = false;
  await f.scheduler.resume(context, target);
  await f.scheduler.processDue(context);
  assert.equal(calls, 1, 'expired occurrence is not submitted on wake');
  assert.equal((await f.scheduler.get(context, plan.scheduleId)).state, 'active');
  f.advance(5000);
  await f.scheduler.processDue(context);
  assert.equal(calls, 2);
});

test('storage wait and budget read failures retain the original scheduled delivery', async (t) => {
  let admission = { allowed: false, reason: 'storage_upgrade_pending' };
  const f = await fixture(t, { canStartBackground: async () => admission });
  const schedule = await f.scheduler.create(context, {
    ...fields,
    operationId: 'blocked',
    rule: { kind: 'once', at: new Date(f.now() + 1000).toISOString() },
  });
  const pending = () =>
    f.storage.transaction(
      context,
      async (tx) => (await tx.get('schedules', schedule.scheduleId)).value.pending,
    );

  f.advance(1000);
  await f.scheduler.processDue(context);
  const first = await pending();
  assert.equal(first.attempted, false);
  let view = await f.scheduler.get(context, schedule.scheduleId);
  assert.deepEqual(view.backgroundPause, { reason: 'storage_upgrade_pending' });
  assert.equal(view.pauseReason, undefined);

  admission = { allowed: false, reason: 'background_budget_unavailable' };
  f.advance(60_000);
  await f.scheduler.processDue(context);
  view = await f.scheduler.get(context, schedule.scheduleId);
  assert.deepEqual(view.backgroundPause, { reason: 'background_budget_unavailable' });
  assert.equal(view.pauseReason, undefined);
  assert.deepEqual((await pending()).delivery, first.delivery);

  admission = { allowed: true };
  f.advance(60_000);
  await f.scheduler.processDue(context);
  assert.deepEqual(f.deliveries, [first.delivery]);
  view = await f.scheduler.get(context, schedule.scheduleId);
  assert.equal(view.state, 'completed');
  assert.equal(view.backgroundPause, undefined);
});
