import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqliteStorage } from '../../../plugins/storage/sqlite/dist/index.js';
import { createBackgroundBudgetService, createModelUsageService } from '@hi-harness/model-usage';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
async function fixture(t, at = '2026-11-25T00:00:00Z', timezone = 'Asia/Shanghai') {
  const root = await mkdtemp(join(tmpdir(), 'hh-background-budget-'));
  let storage = await openSqliteStorage({ dataRoot: root });
  let clock = Date.parse(at);
  const create = () =>
    createBackgroundBudgetService({
      storage,
      usage: storage.stats.usage,
      now: () => clock,
      defaultTimezone: timezone,
    });
  let budget = create();
  let sequence = 0;
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    get budget() {
      return budget;
    },
    get storage() {
      return storage;
    },
    setTime(at) {
      clock = typeof at === 'number' ? at : Date.parse(at);
    },
    create,
    async record(tokens, options = {}) {
      const usage = createModelUsageService({
        store: storage.stats.usage,
        onError: assert.fail,
      });
      await usage.record(options.context ?? context, {
        id: options.id ?? String(++sequence),
        scenario: 'goal_chat',
        source: options.source ?? 'background',
        sessionId: 's',
        title: 'fixture',
        sequence: options.sequence ?? 1,
        occurredAt: options.at ?? new Date(clock).toISOString(),
        ...(tokens === null
          ? {}
          : { usage: { inputTokens: tokens - 1, outputTokens: 1, cachedInputTokens: tokens - 2 } }),
      });
    },
    async restart() {
      await storage.close();
      storage = await openSqliteStorage({ dataRoot: root });
      budget = create();
    },
  };
}

test('admission requests only background usage while public policy reads stay complete', async (t) => {
  const at = '2026-11-25T00:00:00Z';
  const f = await fixture(t, at);
  const other = { ...context, scope: { ...context.scope, agentId: 'other' } };
  await f.record(100_000_000, { source: 'user' });
  await f.record(200, { source: 'unknown' });
  await f.record(null);
  await f.record(99_999_990, { context: other });

  const reads = [];
  const budget = createBackgroundBudgetService({
    storage: f.storage,
    usage: {
      async accountTotals(ctx, start, end, source) {
        const totals = await f.storage.stats.usage.accountTotals(ctx, start, end, source);
        reads.push({ source, totals });
        return totals;
      },
    },
    now: () => Date.parse(at),
    defaultTimezone: 'UTC',
  });
  assert.deepEqual(await budget.checkAdmission(context), { allowed: true });
  assert.equal(reads[0].source, 'background');
  assert.deepEqual(reads[0].totals.background, {
    calls: 2,
    usageCalls: 1,
    totalTokens: 99_999_990,
  });
  for (const key of ['user', 'unknown'])
    assert.deepEqual(reads[0].totals[key], { calls: 0, usageCalls: 0, totalTokens: null });

  await f.record(10);
  const denied = await budget.checkAdmission(other);
  assert.equal(denied.reason, 'background_budget_exhausted');
  assert.equal(denied.budget.usedTokens, 100_000_000);
  assert.ok(await budget.claimPauseNotification(context, denied.budget.cycleStart));
  assert.ok(reads.every((read) => read.source === 'background'));
  const snapshot = await budget.snapshot(context);
  assert.equal(snapshot.usage.user.totalTokens, 100_000_000);
  assert.equal(snapshot.usage.unknown.totalTokens, 200);
  assert.deepEqual((await budget.executionPolicy(other)).usage, snapshot.usage);
});

test('same account shares observed totals across Agents; user/unknown and other accounts never consume budget', async (t) => {
  const f = await fixture(t);
  await f.record(20);
  const otherAgent = { ...context, scope: { ...context.scope, agentId: 'g2' } };
  await f.record(30, { context: otherAgent });
  await f.record(100, { source: 'user' });
  await f.record(200, { source: 'unknown' });
  for (const scope of [
    { ...context.scope, accountId: 'b' },
    { ...context.scope, tenantId: 'other' },
  ])
    await f.record(1_000_000_000, { context: { ...context, scope } });
  const a = await f.budget.snapshot(context);
  const b = await f.budget.snapshot(otherAgent);
  assert.deepEqual(a, b);
  assert.equal(a.usedTokens, 50);
  assert.equal(a.remainingTokens, 99_999_950);
  assert.deepEqual(a.usage.background, { calls: 2, usageCalls: 2, totalTokens: 50 });
  assert.equal(a.usage.user.totalTokens, 100);
  assert.equal(a.usage.unknown.totalTokens, 200);
});

test('08:00 cycles survive restart and charge late cumulative usage to the Run start cycle', async (t) => {
  const f = await fixture(t, '2026-11-24T23:59:00Z');
  await f.record(20, { id: 'run' });
  const before = await f.budget.snapshot(context);
  assert.equal(before.cycleStart, '2026-11-24T00:00:00.000Z');
  assert.equal(before.cycleEnd, '2026-11-25T00:00:00.000Z');
  await f.restart();
  assert.deepEqual(await f.budget.snapshot(context), before);
  f.setTime('2026-11-25T00:00:00Z');
  await f.record(100, { id: 'run', sequence: 2 });
  const after = await f.budget.snapshot(context);
  assert.equal(after.cycleStart, before.cycleEnd);
  assert.equal(after.usedTokens, 0);
  await f.record(10);
  assert.equal((await f.budget.snapshot(context)).usedTokens, 10);
});

test('concurrent patches do not lose another field and invalid settings cannot name a foreign account', async (t) => {
  const f = await fixture(t);
  const second = f.create();
  await Promise.all([
    f.budget.update(context, { limit: 200_000_000 }),
    second.update(context, { timezone: 'Europe/London' }),
  ]);
  const result = await f.budget.snapshot(context);
  assert.equal(result.limit, 200_000_000);
  assert.equal(result.pendingTimezone, 'Europe/London');
  for (const input of [
    { limit: 10 },
    { timezone: 'not/a/zone' },
    { timezone: '+08:00' },
    { accountId: 'b', limit: null },
    {},
  ])
    await assert.rejects(f.budget.update(context, input), { code: 'invalid_request' });
});

test('pause notification requires a denied admission and is claimed once per account cycle across restart and Agents', async (t) => {
  const f = await fixture(t);
  await f.record(100_000_000);
  const observed = await f.budget.snapshot(context);
  const cycle = observed.cycleStart;
  assert.equal(await f.budget.claimPauseNotification(context, cycle), false);
  assert.deepEqual(await f.budget.checkAdmission(context), {
    allowed: false,
    reason: 'background_budget_exhausted',
    budget: {
      cycleStart: cycle,
      cycleEnd: observed.cycleEnd,
      limit: 100_000_000,
      usedTokens: 100_000_000,
      observedAt: observed.observedAt,
      timezone: 'Asia/Shanghai',
    },
  });
  const otherAgent = { ...context, scope: { ...context.scope, agentId: 'other' } };
  const claims = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      f.budget.claimPauseNotification(i % 2 ? otherAgent : context, cycle),
    ),
  );
  assert.equal(claims.filter(Boolean).length, 1);
  await f.restart();
  assert.equal(await f.budget.claimPauseNotification(context, cycle), false);
  await f.budget.update(context, { limit: 200_000_000 });
  assert.equal(await f.budget.canStart(context), true);
  await f.budget.update(context, { limit: 100_000_000 });
  assert.equal(await f.budget.canStart(context), false);
  assert.equal(await f.budget.claimPauseNotification(context, cycle), false);
  f.setTime('2026-11-26T00:00:00Z');
  assert.equal((await f.budget.snapshot(context)).pausedThisCycle, false);
  await f.record(100_000_000);
  assert.equal(await f.budget.canStart(context), false);
  assert.equal(await f.budget.claimPauseNotification(context, cycle), false);
  assert.equal(
    await f.budget.claimPauseNotification(context, (await f.budget.snapshot(context)).cycleStart),
    true,
  );
});

test('a user pause holds every admission until resumed, across Agents, restarts and cycle resets', async (t) => {
  const f = await fixture(t);
  const paused = await f.budget.update(context, { paused: true });
  assert.equal(paused.pausedByUser, true);
  assert.equal(paused.allowed, true, 'the budget itself still allows background work');
  const held = { allowed: false, reason: 'background_paused_by_user' };
  const otherAgent = { ...context, scope: { ...context.scope, agentId: 'other' } };
  for (const agent of [context, otherAgent])
    assert.deepEqual(await f.budget.checkAdmission(agent), held);
  assert.equal(await f.budget.canStart(context), false);
  assert.equal(await f.budget.claimPauseNotification(context, paused.cycleStart), false);

  await f.budget.update(context, { limit: null });
  assert.deepEqual(await f.budget.checkAdmission(context), held);
  await f.budget.update(context, { limit: 100_000_000 });
  const unreadableUsage = createBackgroundBudgetService({
    storage: f.storage,
    usage: {
      async accountTotals() {
        throw new Error('usage query failed');
      },
    },
    now: () => Date.parse('2026-11-25T00:00:00Z'),
  });
  assert.deepEqual(await unreadableUsage.checkAdmission(context), held);

  await f.restart();
  f.setTime('2026-11-26T00:00:00Z');
  assert.equal((await f.budget.snapshot(context)).pausedByUser, true);
  assert.deepEqual(await f.budget.checkAdmission(context), held);
  const resumed = await f.budget.update(context, { paused: false });
  assert.equal(resumed.pausedByUser, false);
  assert.deepEqual(await f.budget.checkAdmission(context), { allowed: true });
});

test('a pause committed by another Agent during a usage read holds the pending start', async (t) => {
  const f = await fixture(t);
  const other = { ...context, scope: { ...context.scope, agentId: 'other' } };
  const held = { allowed: false, reason: 'background_paused_by_user' };
  for (const limit of [100_000_000, null, 10_000_000]) {
    await f.budget.update(context, { paused: false, limit: 100_000_000 });
    let paused = false;
    const pending = createBackgroundBudgetService({
      storage: f.storage,
      usage: {
        async accountTotals(...args) {
          if (paused) throw new Error('a paused retry must not start another usage read');
          const totals = await f.storage.stats.usage.accountTotals(...args);
          paused = true;
          await f.budget.update(other, { paused: true, limit });
          return totals;
        },
      },
      now: () => Date.parse('2026-11-25T00:00:00Z'),
    });
    await f.record(10_000_000);
    assert.deepEqual(await pending.checkAdmission(context), held);
    const snapshot = await f.budget.snapshot(context);
    assert.equal(snapshot.pausedByUser, true);
    assert.equal(snapshot.pausedThisCycle, false);
    assert.equal(await f.budget.claimPauseNotification(context, snapshot.cycleStart), false);
  }
  await f.budget.update(other, { paused: false });
  assert.equal((await f.budget.checkAdmission(context)).reason, 'background_budget_exhausted');
});

test('a pause before recording a quota denial cannot consume the pause notification', async (t) => {
  const f = await fixture(t);
  await f.record(100_000_000);
  let pauseAfterUsage = false;
  let queries = 0;
  const pending = createBackgroundBudgetService({
    storage: {
      async accountTransaction(ctx, action) {
        const result = await f.storage.accountTransaction(ctx, action);
        if (pauseAfterUsage) {
          pauseAfterUsage = false;
          await f.budget.update(context, { paused: true });
        }
        return result;
      },
    },
    usage: {
      async accountTotals(...args) {
        queries++;
        pauseAfterUsage = true;
        return f.storage.stats.usage.accountTotals(...args);
      },
    },
    now: () => Date.parse('2026-11-25T00:00:00Z'),
  });
  assert.deepEqual(await pending.checkAdmission(context), {
    allowed: false,
    reason: 'background_paused_by_user',
  });
  assert.equal(queries, 1);
  const snapshot = await f.budget.snapshot(context);
  assert.equal(snapshot.pausedThisCycle, false);
  assert.equal(await f.budget.claimPauseNotification(context, snapshot.cycleStart), false);
  await f.budget.update(context, { paused: false });
  assert.equal((await f.budget.checkAdmission(context)).reason, 'background_budget_exhausted');
  assert.equal(await f.budget.claimPauseNotification(context, snapshot.cycleStart), true);
});

test('switching to unlimited resumes admission and uses normal execution policy during a usage query failure', async (t) => {
  const f = await fixture(t);
  await f.record(100_000_000);
  assert.equal((await f.budget.checkAdmission(context)).allowed, false);

  let usageQueries = 0;
  const budget = createBackgroundBudgetService({
    storage: f.storage,
    usage: {
      async accountTotals() {
        usageQueries++;
        throw new Error('usage query failed');
      },
    },
    now: () => Date.parse('2026-11-25T00:00:00Z'),
  });
  await assert.rejects(budget.checkAdmission(context), /usage query failed/);
  assert.equal(usageQueries, 1);

  const saved = await f.budget.update(context, { limit: null });
  assert.equal(saved.usedTokens, 100_000_000);
  assert.deepEqual(await budget.checkAdmission(context), { allowed: true });
  const execution = await budget.executionPolicy(context);
  assert.equal(execution.mergeWindowMs, 60_000);
  assert.equal(execution.reminderStage, 'abundant');
  assert.equal(await budget.claimPauseNotification(context, saved.cycleStart), false);
  assert.equal(usageQueries, 1);

  await f.budget.update(context, { limit: 100_000_000 });
  await assert.rejects(budget.checkAdmission(context), /usage query failed/);
  assert.equal((await f.budget.checkAdmission(context)).allowed, false);
});

test('a time zone change keeps the old boundary and starts a shortened transition cycle', async (t) => {
  const f = await fixture(t, '2026-11-25T12:00:00Z', 'UTC');
  await f.record(60_000_000);
  const queued = await f.budget.update(context, { timezone: 'Asia/Shanghai' });
  assert.equal(queued.timezone, 'UTC');
  assert.equal(queued.pendingTimezone, 'Asia/Shanghai');
  assert.equal(queued.cycleStart, '2026-11-25T08:00:00.000Z');
  assert.equal(queued.cycleEnd, '2026-11-26T08:00:00.000Z');
  assert.equal(queued.usedTokens, 60_000_000);
  assert.equal(queued.timeProgress, 4 / 15);

  await f.restart();
  f.setTime(queued.cycleEnd);
  const transition = await f.budget.snapshot(context);
  assert.equal(transition.timezone, 'Asia/Shanghai');
  assert.equal(transition.pendingTimezone, null);
  assert.equal(transition.cycleStart, queued.cycleEnd);
  assert.equal(transition.cycleEnd, '2026-11-27T00:00:00.000Z');
  assert.equal(transition.usedTokens, 0);
  assert.equal(transition.timeProgress, 0);

  f.setTime('2026-11-26T12:00:00Z');
  await f.record(70_000_000);
  const observed = await f.budget.snapshot(context);
  assert.equal(observed.timeProgress, 4 / 7);
  assert.equal(observed.usedTokens, 70_000_000);
  assert.equal(observed.mergeLevel, 'restrained');

  f.setTime(transition.cycleEnd);
  const normal = await f.budget.snapshot(context);
  assert.equal(normal.cycleStart, transition.cycleEnd);
  assert.equal(normal.cycleEnd, '2026-11-28T00:00:00.000Z');
  assert.equal(normal.usedTokens, 0);
  assert.equal(normal.timeProgress, 0);
  assert.equal(normal.mergeLevel, 'normal');
});

test('rescheduling the reset recalculates progress without moving the cycle start or spend', async (t) => {
  const f = await fixture(t, '2026-11-25T12:00:00Z', 'UTC');
  await f.record(60_000_000);
  const observed = await f.budget.snapshot(context);
  assert.equal(observed.timeProgress, 4 / 15);
  assert.equal(observed.mergeLevel, 'conservative');

  const saved = await f.budget.update(context, { resetTime: '13:00' });
  assert.equal(saved.cycleStart, observed.cycleStart);
  assert.equal(saved.cycleEnd, '2026-11-25T13:00:00.000Z');
  assert.equal(saved.usedTokens, observed.usedTokens);
  assert.equal(saved.timeProgress, 4 / 5);

  await f.restart();
  assert.deepEqual(await f.budget.snapshot(context), saved);
  f.setTime(saved.cycleEnd);
  const next = await f.budget.snapshot(context);
  assert.equal(next.cycleStart, saved.cycleEnd);
  assert.equal(next.cycleEnd, '2026-11-26T13:00:00.000Z');
  assert.equal(next.usedTokens, 0);
  assert.equal(next.timeProgress, 0);
  assert.equal(next.mergeLevel, 'normal');
});
