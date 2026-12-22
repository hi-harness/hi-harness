import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { createGoalWorkspace } from '../../packages/goals/dist/index.js';
import { createSchedulerService } from '../../packages/scheduler/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { createDesktopGoals } from '../../apps/runtime-service/dist/bootstrap/goals/desktop-goals.js';
import { createGoalDefaultSchedules } from '../../apps/runtime-service/dist/bootstrap/goals/goal-default-schedules.js';
import {
  createDefaultSchedules,
  needsLegacyReviewExcerpts,
} from '../../apps/runtime-service/dist/bootstrap/schedules/default-schedules.js';
import { createScheduledConversationRouting } from '../../apps/runtime-service/dist/bootstrap/events/event-processing.js';

const context = {
  scope: { tenantId: 'goal-defaults', accountId: 'owner', agentId: 'pa' },
  principalId: 'owner',
  requestId: 'fixture',
  traceId: 'fixture',
};
const goalInput = {
  title: 'Track delivery',
  description: 'Review real progress without duplicating work',
  kind: 'outcome',
};

async function fixture(t, hooks = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hh-goal-defaults-'));
  let storage, conversations, scheduler, defaults, workspace, desktopGoals, tools;
  let clock = Date.now();
  let call = 0;
  const deliveries = [];
  async function open() {
    storage = await openSqliteStorage({ dataRoot: root });
    conversations = createConversationService({
      storage,
      runtimeProfileId: 'test',
      authorizeDispatch: async () => {},
    });
    scheduler = createSchedulerService({
      storage,
      now: () => clock,
      ingest: async () => assert.fail('Goal defaults must never use Event/Decision delivery'),
      ...createScheduledConversationRouting(storage, {
        ...conversations,
        async enqueueBackground(ctx, input) {
          deliveries.push(structuredClone(input));
          return conversations.enqueueBackground(ctx, input);
        },
      }),
    });
    const schedulerPort = hooks.scheduler?.(scheduler) ?? scheduler;
    const storagePort = hooks.storage?.(storage) ?? storage;
    defaults = createGoalDefaultSchedules({
      displayLanguage: hooks.displayLanguage,
      storage: storagePort,
      scheduler: schedulerPort,
      conversations,
      goalsRoot: join(root, 'goals'),
      now: () => clock,
    });
    const goalHooks = {
      onGoalCreated: (ctx, goalId) => defaults.created(ctx, goalId),
      async onGoalChanged(ctx, goalId) {
        await defaults.changed(ctx, goalId);
        const goal = await storage.goals.get(ctx.scope, goalId);
        await scheduler.resume(ctx, { type: 'goal_session', id: goal.goalSessionId });
      },
    };
    workspace = createGoalWorkspace(storage, { root: join(root, 'goals') });
    desktopGoals = createDesktopGoals(storage, conversations, workspace, goalHooks);
    tools = createGoalToolService(storage, goalHooks);
  }
  async function close() {
    await defaults.close();
    await workspace.drain();
    await scheduler.close();
    await conversations.close();
    await storage.close();
  }
  await open();
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    deliveries,
    get storage() {
      return storage;
    },
    get scheduler() {
      return scheduler;
    },
    get conversations() {
      return conversations;
    },
    get defaults() {
      return defaults;
    },
    invoke: (name, input, ctx = context) =>
      tools.invoke(ctx, {
        name,
        input,
        runId: 'fixture',
        callId: `call-${++call}`,
      }),
    updateGoal: (input, ctx = context) => desktopGoals(ctx).updateGoal(input),
    async create() {
      const main = await conversations.main(context);
      return this.invoke('goals_create', { ...goalInput, homeConversationId: main.conversationId });
    },
    schedules: (goalId) => scheduler.list(context, { goalId, state: 'all', limit: 100 }),
    at: (value) => {
      clock = value;
    },
    async restart() {
      await close();
      await open();
      await defaults.resume(context);
    },
  };
}

test('retargeting a schedule rejects invalid destinations without losing the previous plan', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const [plan] = (await f.schedules(goal.goalId)).items;
  const move = (version, target) =>
    f.scheduler.update(context, plan.scheduleId, version, { target });

  const main = { type: 'main_session', id: goal.homeConversationId };
  const moved = await move(plan.version, main);
  assert.deepEqual(moved.target, main);

  // Passing the Goal ID instead of its session ID would cancel the plan on the next fire.
  const wrongTarget = { type: 'goal_session', id: goal.goalId };
  await assert.rejects(move(plan.version, wrongTarget), { code: 'conflict' });
  await assert.rejects(move(moved.version, wrongTarget), { code: 'invalid_request' });
  assert.deepEqual(await f.scheduler.get(context, plan.scheduleId), moved);

  const corrected = await move(moved.version, { type: 'goal_session', id: goal.goalSessionId });
  assert.deepEqual(corrected.target, plan.target);
});

async function mainReminder(t, state) {
  const f = await fixture(t);
  f.at(Date.parse('2026-11-01T00:00:00Z'));
  const goal = (await f.create()).output;
  const source = await f.conversations.goal(context, { goalId: goal.goalId, title: goal.title });
  const plan = await f.scheduler.create(context, {
    operationId: 'main-reminder',
    source: { conversationId: source.conversationId, goalId: goal.goalId },
    target: { type: 'main_session', id: goal.homeConversationId },
    rule: { kind: 'interval', seconds: 10 },
    timezone: 'UTC',
    instruction: 'Review delivery progress',
    missedFirePolicy: 'once',
  });
  const edit = await f.updateGoal({
    goalId: goal.goalId,
    expectedRevision: goal.revision,
    patch: { state },
  });
  assert.equal(edit.isError, false);
  assert.equal(edit.output.state, state);
  const target = { type: 'goal_session', id: goal.goalSessionId };
  return { f, plan, goal: edit.output, target };
}

for (const state of ['achieved', 'cancelled']) {
  test(`a reminder stays in Main when the requested goal is ${state}`, async (t) => {
    const { f, plan, target } = await mainReminder(t, state);
    // A null target restores the goal that originally scheduled the reminder.
    for (const destination of [target, null]) {
      await assert.rejects(
        f.scheduler.update(context, plan.scheduleId, plan.version, { target: destination }),
        { code: 'invalid_request' },
      );
    }
    assert.deepEqual(await f.scheduler.get(context, plan.scheduleId), plan);
    f.at(Date.parse(plan.nextFireAt));
    await f.scheduler.processDue(context);
    assert.deepEqual(
      f.deliveries.map((entry) => entry.conversationId),
      [plan.target.id],
    );
    const after = await f.scheduler.get(context, plan.scheduleId);
    assert.equal(after.state, 'active');
    assert.equal(after.lastFiredAt, plan.nextFireAt);
  });
}

test('a reminder moved to a paused goal waits for it to resume', async (t) => {
  const { f, plan, goal, target } = await mainReminder(t, 'paused');
  const moved = await f.scheduler.update(context, plan.scheduleId, plan.version, { target });
  f.at(Date.parse(moved.nextFireAt));
  await f.scheduler.processDue(context);
  assert.equal(f.deliveries.length, 0);
  const resumed = await f.updateGoal({
    goalId: goal.goalId,
    expectedRevision: goal.revision,
    patch: { state: 'active' },
  });
  assert.equal(resumed.isError, false);
  await f.scheduler.processDue(context);
  assert.deepEqual(
    f.deliveries.map((entry) => entry.expectedTarget),
    [{ purpose: 'goal', goalId: goal.goalId }],
  );
  assert.equal((await f.scheduler.get(context, plan.scheduleId)).state, 'active');
});

test('restart and ordinary edits neither resurrect deleted plans nor overwrite user instructions', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const plans = (await f.schedules(goal.goalId)).items;
  await f.scheduler.delete(context, plans[0].scheduleId, plans[0].version);
  const custom = await f.scheduler.update(context, plans[1].scheduleId, plans[1].version, {
    instruction: 'Only review the user-selected source',
    rule: { kind: 'cron', expression: '0 20 * * *' },
    timezone: 'Pacific/Honolulu',
  });
  await f.restart();
  await f.invoke('goals_edit', {
    goalId: goal.goalId,
    expectedRevision: goal.revision,
    patch: { title: 'Changed title' },
  });
  await f.defaults.created(context, goal.goalId);
  assert.equal((await f.schedules(goal.goalId)).items.length, 2);
  assert.deepEqual(await f.scheduler.get(context, custom.scheduleId), custom);
});

test('built-in schedules follow the display language and preserve the live schedule and user edits', async (t) => {
  let locale = 'zh-CN';
  const f = await fixture(t, { displayLanguage: () => locale });
  const initialize = createDefaultSchedules({
    storage: f.storage,
    scheduler: f.scheduler,
    conversations: f.conversations,
  });
  await initialize(context, false, true, locale);
  const goal = (await f.create()).output;
  const goalPlans = (await f.schedules(goal.goalId)).items;
  const checkin = goalPlans.find((plan) => plan.instruction.startsWith('【Goal 事件与待办巡检】'));
  const review = goalPlans.find((plan) => plan.instruction.startsWith('【Goal 每日复盘】'));
  assert.ok(checkin && review);
  const all = (await f.scheduler.list(context, { state: 'all', limit: 100 })).items;
  const chat = all.find((plan) => plan.instruction.startsWith('【每日沟通复盘】'));
  const quality = all.find(
    (plan) => !plan.source.goalId && plan.instruction.startsWith('【Goal 与待办质量巡查】'),
  );
  const edited = await f.scheduler.update(context, review.scheduleId, review.version, {
    instruction: '保留我自己的复盘说明',
    timezone: 'Pacific/Honolulu',
  });
  const moved = await f.scheduler.update(context, chat.scheduleId, chat.version, {
    rule: { kind: 'cron', expression: '0 15 * * *' },
    state: 'paused',
  });
  locale = 'en';
  await initialize(context, false, true, locale);
  await f.defaults.resume(context);
  const live = (plan) => f.scheduler.get(context, plan.scheduleId);
  const localized = await live(chat);
  assert.equal(localized.instruction.split('\n')[0], 'Daily chat review');
  assert.match(localized.instruction, /hh-goal\/playbooks\/main-style-review\.md/);
  assert.equal(localized.state, moved.state);
  assert.deepEqual(localized.rule, moved.rule);
  assert.match((await live(quality)).instruction, /^Goal and task check[\s\S]*Main conversation/);
  assert.match((await live(checkin)).instruction, /^Goal check-in[\s\S]*Workspace:/);
  assert.deepEqual(await live(review), edited);
  assert.equal(
    await needsLegacyReviewExcerpts(
      f.storage,
      context,
      chat.scheduleId,
      localized.instruction,
      chat.source.conversationId,
    ),
    false,
  );
  // A restart and a trip back to the original locale keep the same IDs and user overrides.
  await initialize(context, false, true, locale);
  assert.equal((await live(chat)).version, localized.version);
  locale = 'zh-CN';
  await initialize(context, false, true, locale);
  await f.defaults.resume(context);
  assert.equal((await live(chat)).instruction, chat.instruction);
  assert.equal((await live(checkin)).instruction, checkin.instruction);
  assert.deepEqual(await live(review), edited);
});
