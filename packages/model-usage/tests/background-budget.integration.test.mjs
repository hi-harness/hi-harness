import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  openSqliteStorage,
  attachModelUsageSqlite,
} from '../../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createBackgroundBudgetService, createModelUsageService } from '@hh/model-usage';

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
      usage: attachModelUsageSqlite(storage),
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
        store: attachModelUsageSqlite(storage),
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
