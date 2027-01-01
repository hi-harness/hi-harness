import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { testDirectory } from '../support/test-directory.mjs';
import { computeAgentDirName, openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createConversationService,
  goalScheduleRuns,
} from '../../packages/conversations/dist/index.js';
import {
  createGoalFollowups,
  createGoalTaskService,
  createGoalWorkspace,
} from '../../packages/goals/dist/index.js';
import { createSchedulerService } from '../../packages/scheduler/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { createDesktopGoals } from '../../apps/runtime-service/dist/bootstrap/goals/desktop-goals.js';
import { goalScheduleEditor } from '../../apps/runtime-service/dist/bootstrap/schedules/goal-schedule-editor.js';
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
  const root = hooks.root ?? (await testDirectory('hh-goal-defaults-'));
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
      storage: hooks.schedulerStorage?.(storage) ?? storage,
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
  t.after(close);
  return {
    root,
    deliveries,
    get workspace() {
      return workspace;
    },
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
  const reminder = {
    source: { conversationId: source.conversationId, goalId: goal.goalId },
    rule: { kind: 'interval', seconds: 10 },
    timezone: 'UTC',
    instruction: 'Review delivery progress',
    missedFirePolicy: 'once',
  };
  const plan = await f.scheduler.create(context, {
    ...reminder,
    operationId: 'main-reminder',
    target: { type: 'main_session', id: goal.homeConversationId },
  });
  const edit = await f.updateGoal({
    goalId: goal.goalId,
    expectedRevision: goal.revision,
    patch: { state },
  });
  assert.equal(edit.isError, false);
  assert.equal(edit.output.state, state);
  const target = { type: 'goal_session', id: goal.goalSessionId };
  return { f, plan, goal: edit.output, target, reminder };
}

for (const state of ['achieved', 'cancelled']) {
  test(`a new reminder cannot default to its source goal when it is ${state}`, async (t) => {
    const { f, reminder } = await mainReminder(t, state);
    for (const input of [
      { ...reminder, operationId: 'omitted' },
      { ...reminder, operationId: 'null', target: null },
    ]) {
      await t.test(`target ${input.operationId}`, async () => {
        await assert.rejects(f.scheduler.create(context, input), { code: 'invalid_request' });
        assert.equal(await f.scheduler.findByOperationId(context, input.operationId), undefined);
      });
    }
  });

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

test('a reminder can default to a paused goal and replay its creation after cancellation', async (t) => {
  const { f, goal, target, reminder } = await mainReminder(t, 'paused');
  const input = { ...reminder, operationId: 'paused-reminder' };
  const plan = await f.scheduler.create(context, input);
  assert.deepEqual(plan.target, target);

  const edit = await f.updateGoal({
    goalId: goal.goalId,
    expectedRevision: goal.revision,
    patch: { state: 'cancelled' },
  });
  assert.equal(edit.output.state, 'cancelled');
  assert.deepEqual(await f.scheduler.create(context, input), plan);
});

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

test('manual schedule edits use the original conversation and never dispatch work', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const [plan] = (await f.schedules(goal.goalId)).items;
  const notifications = [];
  const edit = goalScheduleEditor(
    f.storage,
    {
      ...f.conversations,
      async deliver(ctx, input) {
        notifications.push(input);
        return f.conversations.deliver(ctx, input);
      },
    },
    f.scheduler,
    f.workspace,
  );
  const save = (patch, expectedVersion = plan.version) =>
    edit(context, plan.scheduleId, { expectedVersion, patch });
  await assert.rejects(save({ timezone: 'Invalid/Zone' }), { code: 'invalid_request' });
  await assert.rejects(
    save({ instruction: 'Replaced', rule: { kind: 'cron', expression: 'not-a-cron' } }),
    { code: 'invalid_request' },
  );
  await assert.rejects(save({ target: null }), { code: 'invalid_request' });
  assert.equal((await save({ instruction: plan.instruction })).version, plan.version);
  assert.equal(notifications.length, 0);
  const rule = { kind: 'cron', expression: '10 11 * * 1-5' };
  const preview = { rule, timezone: 'Asia/Tokyo' };
  const projected = await edit(context, plan.scheduleId, {
    expectedVersion: plan.version,
    preview,
  });
  assert.equal(projected.upcoming.length, 3);
  assert.ok(projected.upcoming.every((value) => value.endsWith('T02:10:00.000Z')));
  assert.equal(notifications.length, 0);
  assert.deepEqual(await f.scheduler.get(context, plan.scheduleId), plan);
  await assert.rejects(
    edit(context, plan.scheduleId, {
      expectedVersion: plan.version,
      preview,
      patch: { state: 'paused' },
    }),
    { code: 'invalid_request' },
  );
  const saved = await save({
    ...preview,
    state: 'paused',
    instruction: 'Only check the release notes.',
  });
  assert.equal(saved.timezone, 'Asia/Tokyo');
  assert.equal(saved.version, plan.version + 1);
  for (const key of [
    'target',
    'sessionPolicy',
    'missedFirePolicy',
    'startWindowSeconds',
    'lastFiredAt',
  ])
    assert.deepEqual(saved[key], plan[key]);
  await assert.rejects(save({ state: 'active' }), { code: 'conflict' });
  assert.equal(notifications.length, 2);
  assert.equal(
    notifications.every((item) => item.wake === 'next' && item.trigger.kind === 'platform'),
    true,
  );
  assert.deepEqual(
    new Set(notifications.map((item) => item.conversationId)),
    new Set([goal.homeConversationId, plan.source.conversationId]),
  );
  const text = notifications[0].text;
  for (const expected of [
    plan.scheduleId,
    plan.rule.expression,
    rule.expression,
    saved.instruction,
  ])
    assert.ok(text.includes(expected));
  await f.restart();
  const reloaded = await f.scheduler.get(context, plan.scheduleId);
  assert.equal(reloaded.instruction, saved.instruction);
  assert.deepEqual(reloaded.rule, rule);
  assert.equal(reloaded.timezone, 'Asia/Tokyo');
  assert.equal(reloaded.state, 'paused');
  assert.equal(f.deliveries.length, 0);
});

async function interruptedInstallation(t) {
  const root = await testDirectory('hh-enrollment-');
  const writer = fileURLToPath(new URL('./goal-schedule-crash.mjs', import.meta.url));
  for (const [phase, exit] of [
    ['create', 42],
    ['recover', 43],
  ]) {
    const child = spawnSync(
      process.execPath,
      [writer, root, phase, JSON.stringify({ context, goalInput })],
      {
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.equal(child.status, exit, child.error?.message ?? child.stderr);
  }
  const f = await fixture(t, { root });
  const {
    items: [goal],
  } = await f.storage.goals.list(context.scope, { limit: 1 });
  assert.equal(goal.state, 'active');
  await f.defaults.resume({ ...context, principalId: 'another-owner' });
  const partial = (await f.schedules(goal.goalId)).items;
  assert.equal(partial.length, 1);
  return { f, goal, plan: partial[0] };
}

test('a committed Goal recovers across exits before registration and before the first plan acknowledgement', async (t) => {
  const { f, goal, plan } = await interruptedInstallation(t);
  const ids = async () =>
    (await f.schedules(goal.goalId)).items.map((item) => item.scheduleId).sort();
  const edited = await f.scheduler.update(context, plan.scheduleId, plan.version, {
    instruction: 'Only check the release notes.',
    state: 'paused',
  });
  await f.defaults.resume(context);
  const recovered = await ids();
  assert.equal(recovered.length, 3);
  assert.ok(recovered.includes(edited.scheduleId));
  assert.deepEqual(await f.scheduler.get(context, edited.scheduleId), edited);
  await f.defaults.changed(context, goal.goalId);
  await f.restart();
  assert.deepEqual(await ids(), recovered);
});

async function endGoal(f, goal, state) {
  const result = await f.storage.goals.update(context.scope, {
    goalId: goal.goalId,
    expectedRevision: goal.revision,
    patch: { state },
  });
  assert.equal(result.status, 'updated');
}

test('a terminal Goal cancels a committed plan whose acknowledgement was lost on exit', async (t) => {
  const { f, goal, plan } = await interruptedInstallation(t);
  await endGoal(f, goal, 'cancelled');
  for (let restart = 0; restart < 2; restart++) {
    await f.restart();
    const { items } = await f.schedules(goal.goalId);
    assert.deepEqual(
      items.map(({ scheduleId, state }) => [scheduleId, state]),
      [[plan.scheduleId, 'cancelled']],
    );
  }
});

async function enroll(f) {
  await f.defaults.resume(context);
  const main = await f.conversations.main(context);
  const goals = createGoalTaskService(f.storage, { enrollDefaultSchedules: true });
  return goals.createGoal(context, { ...goalInput, homeConversationId: main.conversationId });
}

// Suspend a second consumer immediately after the real target check.
async function recoverAfterValidation(f, storage, afterValidation, afterCommit) {
  const routing = createScheduledConversationRouting(storage, f.conversations);
  const installer = createSchedulerService({
    storage,
    ingest: async () => assert.fail('Unexpected delivery'),
    ...routing,
    async validateTarget(...args) {
      await routing.validateTarget(...args);
      await afterValidation();
    },
  });
  let frozen;
  const consumer = createGoalDefaultSchedules({
    storage,
    conversations: f.conversations,
    goalsRoot: join(f.root, 'goals'),
    scheduler: {
      ...installer,
      async create(ctx, input) {
        frozen = input;
        const plan = await installer.create(ctx, input);
        afterCommit?.(plan);
        return plan;
      },
    },
  });
  try {
    await consumer.resume(context);
    return frozen;
  } finally {
    await consumer.close();
    await installer.close();
  }
}

for (const [state, legacy] of [
  ['cancelled', false],
  ['achieved', false],
  ['cancelled', true],
]) {
  test(`a Goal that becomes ${state} after validation blocks the late creation across restarts${legacy ? ' (legacy)' : ''}`, async (t) => {
    const f = await fixture(t);
    const goal = await enroll(f);
    if (legacy) {
      // The original four-plan format predates the cadence field.
      await f.storage.transaction(context, async (tx) => {
        const id = JSON.stringify([context.principalId, 'goal-maintenance', goal.goalId]);
        const { revision, value } = await tx.get('default-schedules', id);
        delete value.cadence;
        await tx.put('default-schedules', { id, expectedRevision: revision, value });
      });
    }
    let stopped = false;
    const frozen = await recoverAfterValidation(f, f.storage, async () => {
      await endGoal(f, goal, state);
      await f.defaults.changed(context, goal.goalId);
      stopped = true;
    });
    assert.equal(stopped, true);
    assert.equal(
      frozen.operationId,
      `goal-maintenance:${goal.goalId}:${legacy ? 'midday' : 'checkin'}`,
    );
    assert.equal((await f.schedules(goal.goalId)).items.length, 0);
    for (let restart = 0; restart < 2; restart++) {
      await f.restart();
      assert.equal((await f.schedules(goal.goalId)).items.length, 0);
      assert.equal(await f.scheduler.findByOperationId(context, frozen.operationId), undefined);
      await assert.rejects(f.scheduler.create(context, frozen), { code: 'conflict' });
    }
  });
}

test('a create committed after an empty cancellation lookup remains recoverable', async (t) => {
  const lookedUp = Promise.withResolvers();
  const committed = Promise.withResolvers();
  const f = await fixture(t, {
    schedulerStorage: (storage) => ({
      transaction: (ctx, work) =>
        storage.transaction(ctx, (tx) =>
          work({
            ...tx,
            async get(collection, id) {
              const row = await tx.get(collection, id);
              if (collection === 'schedules' && !row) {
                lookedUp.resolve();
                await committed.promise;
              }
              return row;
            },
          }),
        ),
    }),
  });
  const goal = await enroll(f);
  // Another SQLite connection can commit between the lookup and the guarded insert.
  const writer = await openSqliteStorage({ dataRoot: f.root });
  let cleanup;
  try {
    await recoverAfterValidation(
      f,
      writer,
      async () => {
        await endGoal(f, goal, 'cancelled');
        cleanup = f.defaults.changed(context, goal.goalId);
        await Promise.race([lookedUp.promise, cleanup]);
      },
      (plan) => {
        committed.resolve(plan);
        throw new Error('Lost creation acknowledgement');
      },
    );
    await assert.rejects(cleanup, { code: 'conflict' });
  } finally {
    await writer.close();
  }
  const plan = await committed.promise;
  assert.equal(plan.state, 'active');
  for (let restart = 0; restart < 2; restart++) {
    await f.restart();
    assert.equal((await f.scheduler.get(context, plan.scheduleId)).state, 'cancelled');
  }
});

test('a failed enrollment rolls back the Goal and session, and retry creates them together', async (t) => {
  const f = await fixture(t);
  await f.defaults.resume(context);
  const main = await f.conversations.main(context);
  const seed = () =>
    createGoalTaskService(f.storage, { enrollDefaultSchedules: true }).createGoalIfEmpty(context, {
      ...goalInput,
      homeConversationId: main.conversationId,
      operationId: 'first-goal',
    });
  const db = new DatabaseSync(
    join(f.storage.databasePath, 'agents', computeAgentDirName(context.scope), 'pa-main.sqlite'),
  );
  try {
    db.exec(`CREATE TRIGGER reject_enrollment BEFORE INSERT ON records
      WHEN NEW.collection = 'default-schedules'
      BEGIN SELECT RAISE(ABORT, 'enrollment failed'); END`);
    await assert.rejects(seed(), /enrollment failed/);
    assert.equal((await f.storage.goals.list(context.scope, { limit: 1 })).items.length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM goal_sessions').get().count, 0);
    db.exec('DROP TRIGGER reject_enrollment');
  } finally {
    db.close();
  }
  const goal = await seed();
  await f.restart();
  const plans = (await f.schedules(goal.goalId)).items;
  assert.equal(plans.length, 3);
  assert.equal((await seed()).goalId, goal.goalId);
  await f.restart();
  assert.deepEqual((await f.schedules(goal.goalId)).items, plans);
});

test('the first upgrade backfills old Goals but a host without defaults leaves later Goals alone', async (t) => {
  const f = await fixture(t);
  const { conversationId } = await f.conversations.main(context);
  const tools = createGoalToolService(f.storage);
  const create = (callId) =>
    tools.invoke(context, {
      name: 'goals_create',
      runId: 'fixture',
      callId,
      input: { ...goalInput, homeConversationId: conversationId },
    });
  const old = (await create('old')).output;
  await f.defaults.resume(context);
  assert.equal((await f.schedules(old.goalId)).items.length, 3);
  const later = (await create('later')).output;
  assert.ok(later.goalId);
  await f.defaults.changed(context, later.goalId);
  await f.restart();
  assert.equal((await f.schedules(later.goalId)).items.length, 0);
});

test('confirmation retries preserve the original enrollment choice', async (t) => {
  const f = await fixture(t);
  await f.defaults.resume(context);
  const { conversationId } = await f.conversations.main(context);
  const followups = createGoalFollowups({
    storage: f.storage,
    conversations: f.conversations,
    goalTasks: createGoalTaskService(f.storage, { enrollDefaultSchedules: true }),
    pluginId: 'fixture',
    ideaId: 'review',
    goalContext: () => ({ description: goalInput.description, rules: [] }),
    activate: async () => {},
    async onGoalCreated() {
      throw new Error('Installation unavailable');
    },
  });
  for (const draftId of ['legacy', 'enrolled']) {
    await f.storage.transaction(context, (tx) =>
      tx.put('goal-followups', {
        id: draftId,
        expectedRevision: null,
        value: {
          draftId,
          conversationId,
          owner: context.principalId,
          title: goalInput.title,
          pluginId: 'fixture',
          ideaId: 'review',
          locale: 'en',
          state: 'confirming',
          confirmationRevision: 1,
          plan: { rules: [], evidenceRefs: [] },
          ...(draftId === 'enrolled' ? { registerDefaults: true } : {}),
        },
      }),
    );
    const { goalId } = await followups.confirm(context, draftId, 1);
    assert.ok(goalId);
    await f.defaults.changed(context, goalId);
    assert.equal((await f.schedules(goalId)).items.length, draftId === 'enrolled' ? 3 : 0);
  }
});

test('recovery skips cancelled Goals and a stale installer cannot forget a concurrent installation', async (t) => {
  const f = await fixture(t);
  await f.defaults.resume(context);
  const desktop = createDesktopGoals(f.storage, f.conversations, f.workspace, {
    async onGoalCreated() {
      throw new Error('Installation unavailable');
    },
  })(context);
  const cancelled = (await desktop.createGoal(goalInput)).output;
  assert.deepEqual(cancelled.warnings, ['trigger_registration_failed']);
  await endGoal(f, cancelled, 'cancelled');
  const active = (await desktop.createGoal(goalInput)).output;
  const slow = createGoalDefaultSchedules({
    storage: f.storage,
    scheduler: f.scheduler,
    goalsRoot: join(f.root, 'goals'),
    displayLanguage: () => 'zh-CN',
    conversations: {
      async goal(ctx, input) {
        // Let another consumer finish with a different locale before this one freezes its input.
        await f.defaults.changed(ctx, input.goalId);
        return f.conversations.goal(ctx, input);
      },
    },
  });
  try {
    await slow.resume(context);
    assert.equal((await f.schedules(cancelled.goalId)).items.length, 0);
    assert.equal((await f.schedules(active.goalId)).items.length, 3);
  } finally {
    await slow.close();
  }
  await endGoal(f, active, 'cancelled');
  await f.restart();
  const plans = (await f.schedules(active.goalId)).items;
  assert.equal(plans.length, 3);
  assert.ok(plans.every((plan) => plan.state === 'cancelled'));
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

test('goal schedule history is scoped, immutable, paged by trigger and excludes unrelated turns', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const [first, second] = (await f.schedules(goal.goalId)).items;
  const routing = createScheduledConversationRouting(f.storage, f.conversations);
  const fire = async (plan, i) => {
    const plannedAt = new Date(Date.UTC(2026, 3, 1, i)).toISOString();
    const requestId = 'schedule:' + plan.scheduleId + ':' + plannedAt;
    await routing.dispatch(context, {
      ...plan,
      requestId,
      plannedAt,
      scheduleVersion: plan.version,
      instruction: 'Check ' + i,
    });
  };
  for (let i = 0; i < 12; i++) await fire(first, i);
  await fire(second, 16);
  const conversationId = first.source.conversationId;
  await f.conversations.enqueueBackground(context, {
    conversationId,
    clientMessageId: 'other',
    text: 'Other',
    trigger: { kind: 'platform', sourceId: 'other', summary: 'Other' },
    policy: { sessionPolicy: 'reuse' },
  });
  // Supply a recorded failed execution without dispatching a native executor.
  await f.storage.transaction(context, async (tx) => {
    const [row] = await tx.conversationRows({
      kind: 'work',
      conversationId,
      clientMessageId: 'schedule:' + first.scheduleId + ':2026-04-01T11:00:00.000Z',
    });
    const runId = 'example-failure';
    const run = {
      conversationId,
      runId,
      sessionId: 'example',
      trigger: row.value.trigger,
      status: 'failed',
      failureReason: 'model_rate_limited',
      messages: [],
      startedAt: '2026-04-01T11:00:02.000Z',
      endedAt: '2026-04-01T11:01:02.000Z',
    };
    await tx.put('conversation-run-details', {
      id: runId,
      expectedRevision: null,
      value: { run, events: [] },
    });
    await tx.put('conversation-work', {
      id: row.id,
      expectedRevision: row.revision,
      value: {
        ...row.value,
        phase: 'settled',
        view: { ...row.value.view, state: 'failed', runId },
      },
    });
  });
  const page = await goalScheduleRuns(f.storage, context, first);
  assert.equal(page.items[0].failureReason, 'model_rate_limited');
  assert.equal(page.items[0].state, 'failed');
  assert.equal(page.items[0].endedAt, '2026-04-01T11:01:02.000Z');
  assert.equal(page.items.length, 10);
  assert.equal(page.items[0].conversationId, conversationId);
  assert.match(page.items[0].input, /Check 11$/);
  assert.equal(
    page.items.some((item) => item.state === 'succeeded'),
    false,
  );
  assert.ok(page.nextCursor);
  await assert.rejects(goalScheduleRuns(f.storage, context, second, page.nextCursor), {
    code: 'invalid_request',
  });
  await assert.rejects(goalScheduleRuns(f.storage, { ...context, principalId: 'other' }, first), {
    code: 'not_found',
  });
  await f.restart();
  const older = await goalScheduleRuns(f.storage, context, first, page.nextCursor);
  assert.equal(older.items.length, 2);
  assert.match(older.items[1].input, /Check 0$/);
  assert.equal(older.nextCursor, undefined);
  assert.equal((await goalScheduleRuns(f.storage, context, second)).items.length, 1);
});

test('timezone edits re-render only intact check-in templates', async (t) => {
  const f = await fixture(t, { displayLanguage: () => 'zh-CN' });
  const goal = (await f.create()).output;
  const plan = (await f.schedules(goal.goalId)).items.find((p) =>
    p.instruction.startsWith('【Goal 事件与待办巡检】'),
  );
  const edit = goalScheduleEditor(f.storage, f.conversations, f.scheduler, f.workspace);
  const update = (p, patch) => edit(context, p.scheduleId, { expectedVersion: p.version, patch });
  const moved = await update(plan, { timezone: 'Pacific/Honolulu' });
  assert.match(moved.instruction, /按计划时区 Pacific\/Honolulu/);
  assert.equal(moved.instruction.replace('Pacific/Honolulu', plan.timezone), plan.instruction);
  const custom = await update(moved, {
    instruction: moved.instruction + '\nOnly report new issues.',
  });
  assert.equal((await update(custom, { timezone: 'UTC' })).instruction, custom.instruction);
});

test('Main-created schedules use their goal target for display, notification and run history', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const target = await f.conversations.goal(context, { goalId: goal.goalId, title: goal.title });
  const plan = await f.scheduler.create(context, {
    operationId: 'retarget',
    source: { conversationId: goal.homeConversationId },
    rule: { kind: 'interval', seconds: 60 },
    timezone: 'UTC',
    instruction: 'Review delivery progress',
    missedFirePolicy: 'once',
  });
  const notices = [];
  const edit = goalScheduleEditor(
    f.storage,
    {
      ...f.conversations,
      async deliver(ctx, input) {
        notices.push(input.conversationId);
        return f.conversations.deliver(ctx, input);
      },
    },
    f.scheduler,
    f.workspace,
  );
  const save = (p) =>
    edit(context, p.scheduleId, {
      expectedVersion: p.version,
      patch: { instruction: 'Read the notes.' },
    });
  await assert.rejects(save(plan), { code: 'not_found' });
  await assert.rejects(
    goalScheduleRuns(f.storage, context, { ...plan, target: { type: 'decision' } }),
    { code: 'not_found' },
  );
  const moved = await f.scheduler.update(context, plan.scheduleId, plan.version, {
    target: { type: 'goal_session', id: goal.goalSessionId },
  });
  const saved = await save(moved);
  assert.deepEqual(notices.sort(), [goal.homeConversationId, target.conversationId].sort());
  const list = await f.scheduler.list(context, {
    goalId: goal.goalId,
    state: 'all',
    limit: 100,
    groupForDisplay: true,
  });
  assert.ok(list.items.some((p) => p.scheduleId === plan.scheduleId));
  const tools = await f.schedules(goal.goalId);
  assert.deepEqual(
    tools.items.map((p) => p.scheduleId).sort(),
    list.items.map((p) => p.scheduleId).sort(),
  );
  const plannedAt = new Date().toISOString();
  await createScheduledConversationRouting(f.storage, f.conversations).dispatch(context, {
    ...saved,
    requestId: 'schedule:' + saved.scheduleId + ':' + plannedAt,
    plannedAt,
    scheduleVersion: saved.version,
  });
  const page = await goalScheduleRuns(f.storage, context, saved);
  assert.equal(page.items[0]?.conversationId, target.conversationId);
});

test('goal edits preserve delivery order, reject oversized titles and close writes after cancellation', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const existing = await f.conversations.goal(context, { goalId: goal.goalId, title: goal.title });
  const title = 'X'.repeat(121);
  const input = { goalId: goal.goalId, expectedRevision: goal.revision };
  assert.equal((await f.updateGoal({ ...input, patch: { title } })).output.error, 'invalid_input');
  assert.equal(
    (await f.conversations.goal(context, { goalId: goal.goalId, title })).conversationId,
    existing.conversationId,
  );
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const notices = [];
  const desktop = createDesktopGoals(
    f.storage,
    {
      ...f.conversations,
      async deliver(ctx, msg) {
        if (msg.conversationId === existing.conversationId) notices.push(msg.text);
        return f.conversations.deliver(ctx, msg);
      },
    },
    f.workspace,
    {
      async onGoalChanged() {
        entered.resolve();
        await gate.promise;
      },
    },
  );
  const first = desktop(context).updateGoal({ ...input, patch: { title: 'B'.repeat(120) } });
  await entered.promise;
  const next = desktop(context).updateGoal({
    ...input,
    expectedRevision: goal.revision + 1,
    patch: { title: 'Changed again' },
  });
  await new Promise((resolve) => setImmediate(resolve));
  gate.resolve();
  const [a, b] = await Promise.all([first, next]);
  assert.equal(a.isError || b.isError, false);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /B{120}/);
  assert.match(notices[1], /Changed again/);
  const cancelled = (
    await f.updateGoal({
      ...input,
      expectedRevision: b.output.revision,
      patch: { state: 'cancelled' },
    })
  ).output;
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(
    (
      await f.updateGoal({
        ...input,
        expectedRevision: cancelled.revision,
        patch: { description: 'Updated' },
      })
    ).isError,
    true,
  );
  const task = await desktop(context).editTask(
    'create',
    { goalId: goal.goalId },
    { title: 'New task', worker: 'human', description: 'Read notes', checkAt: null, dueAt: null },
  );
  assert.equal(task.output.error, 'conflict');
});
