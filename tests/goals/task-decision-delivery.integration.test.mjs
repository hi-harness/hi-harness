import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createConversationService,
  createRuntimeConversationService,
} from '../../packages/conversations/dist/index.js';
import { createTaskConfirmationService, notifyGoalEdit } from '../../packages/goals/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import {
  createBackgroundBudgetService,
  createModelUsageService,
  currentModelUsageSource,
} from '../../packages/model-usage/dist/index.js';
import {
  TaskConfirmationReplySchema,
  goalContactDenial,
} from '../../packages/contracts/dist/index.js';
import { createDebugExecution, debugContext } from '../../packages/conversations/dist/debug.js';
import { startRuntimeService, readConfig } from '../../apps/runtime-service/dist/index.js';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'pa' },
  principalId: 'alice',
  requestId: 'r',
  traceId: 'r',
};
const material = {
  question: '采用单 Agent 验证吗？',
  context: '调查和方案已完成：[方案](/tmp/plan.md)',
  recommendation: '采用单 Agent，影响范围可控。',
  nextAction: '准备隔离测试并验证；不修改线上配置。',
};
async function fixture(t, configure = () => ({})) {
  const root = await mkdtemp(join(tmpdir(), 'hh-confirmation-'));
  let storage = await openSqliteStorage({ dataRoot: root });
  const queue = () =>
    createConversationService({
      storage,
      runtimeProfileId: 'test',
      authorizeDispatch: async () => {},
      ...configure(storage),
    });
  let conversations = queue();
  t.after(async () => {
    await conversations.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const main = await conversations.main(context);
  const goal = await storage.goals.create(context.scope, {
    ownerPrincipalId: 'alice',
    homeConversationId: main.conversationId,
    title: '项目跟进',
    description: '完成受托工作',
    kind: 'ongoing',
  });
  const target = await conversations.goal(context, { goalId: goal.goalId, title: goal.title });
  let { task } = await storage.tasks.create(context.scope, {
    owner: { goalId: goal.goalId },
    worker: 'agent',
    title: '查证并解决图片交付问题',
    description: '调查、方案与验证',
    doneWhen: ['完成验证'],
  });
  const tools = createGoalToolService(storage);
  const result = await tools.invoke(context, {
    name: 'tasks_edit',
    callId: 'proposal',
    runId: 'run',
    taskOwner: { goalId: goal.goalId },
    input: {
      taskId: task.taskId,
      expectedRevision: task.revision,
      patch: { confirmation: material },
    },
  });
  assert.equal(result.isError, false);
  task = result.output;
  const reply = {
    confirmationId: task.confirmation.confirmationId,
    expectedRevision: task.revision,
    decision: 'approve',
    feedback: '',
  };
  return {
    get storage() {
      return storage;
    },
    get conversations() {
      return conversations;
    },
    root,
    goal,
    target,
    task,
    reply,
    tools,
    async reopen() {
      await conversations.close();
      await storage.close();
      storage = await openSqliteStorage({ dataRoot: root });
      conversations = queue();
    },
  };
}
test('old versions, other identities, malformed feedback and agent status bypass are rejected', async (t) => {
  const f = await fixture(t);
  assert.equal(
    TaskConfirmationReplySchema.safeParse({ ...f.reply, decision: 'revise' }).success,
    false,
  );
  for (const patch of [
    { state: 'done' },
    { state: 'closed' },
    { state: 'in_progress' },
    { state: 'open' },
    { worker: 'human' },
  ]) {
    assert.equal(
      (
        await f.storage.tasks.update(context.scope, {
          taskId: f.task.taskId,
          expectedRevision: f.task.revision,
          patch,
        })
      ).status,
      'invalid_transition',
    );
  }
  assert.equal(
    (
      await f.storage.tasks.update(context.scope, {
        taskId: f.task.taskId,
        expectedRevision: f.task.revision,
        patch: { confirmation: { ...material, nextAction: '准备第二版隔离测试' } },
      })
    ).status,
    'updated',
  );
  const service = createTaskConfirmationService(f.storage, f.conversations);
  await assert.rejects(service.respond(context, f.task.taskId, f.reply), /conflict/);
  await assert.rejects(
    service.respond({ ...context, principalId: 'bob' }, f.task.taskId, f.reply),
    /not found/,
  );
  await assert.rejects(
    service.respond(
      { ...context, scope: { ...context.scope, accountId: 'other' } },
      f.task.taskId,
      f.reply,
    ),
    /not found/,
  );
  assert.equal((await f.conversations.snapshot(context)).turns.length, 0);
});
test('cancelling a goal blocks a new confirmation without changing the task or queuing delivery', async (t) => {
  const f = await fixture(t);
  const closed = await f.storage.goals.update(context.scope, {
    goalId: f.goal.goalId,
    expectedRevision: f.goal.revision,
    patch: { state: 'cancelled' },
  });
  assert.equal(closed.status, 'updated');
  const service = createTaskConfirmationService(f.storage, f.conversations);
  await assert.rejects(service.respond(context, f.task.taskId, f.reply), { code: 'conflict' });
  const task = await f.storage.tasks.get(context.scope, f.task.taskId);
  assert.equal(task.state, 'awaiting_confirmation');
  assert.equal(task.revision, f.task.revision);
  assert.deepEqual(
    await f.storage.tasks.pendingConfirmations(context.scope, context.principalId),
    [],
  );
});

for (const legacy of [false, true]) {
  test(
    'lost delivery acknowledgement does not enqueue a second continuation after restart' +
      (legacy ? ' (legacy receipt)' : ''),
    async (t) => {
      const f = await fixture(t);
      let sent;
      const original = f.conversations;
      const service = createTaskConfirmationService(f.storage, {
        ...original,
        deliver: async (ctx, input) => {
          sent = { ...input };
          if (legacy) delete sent.userAction;
          await original.deliver(ctx, sent);
          throw new Error('reply lost');
        },
      });
      const result = await service.respond(context, f.task.taskId, f.reply);
      assert.equal(result.delivery, 'pending');
      await f.reopen();
      await createTaskConfirmationService(f.storage, f.conversations).flush(context);
      assert.equal((await f.conversations.snapshot(context)).turns.length, 1);
      assert.deepEqual(
        await f.storage.tasks.pendingConfirmations(context.scope, context.principalId),
        [],
      );
      await assert.rejects(f.conversations.deliver(context, { ...sent, text: 'Different' }), {
        code: 'conflict',
      });
    },
  );
}

async function exhaustBudget(storage, ctx) {
  await createModelUsageService({ store: storage.stats.usage, onError: assert.fail }).record(ctx, {
    id: 'prior',
    scenario: 'goal_chat',
    source: 'background',
    sessionId: 'other',
    title: 'Prior',
    sequence: 1,
    occurredAt: new Date().toISOString(),
    usage: { inputTokens: 99_999_999, outputTokens: 1 },
  });
}

test('a decision respects manual pause across restart, then passes an exhausted queue head', async (t) => {
  let budget;
  const f = await fixture(t, (storage) => {
    budget = createBackgroundBudgetService({ storage, usage: storage.stats.usage });
    return {
      execution: createDebugExecution(storage, 0),
      context: debugContext,
      canStartBackground: budget.checkAdmission,
      pollIntervalMs: 20,
    };
  });
  await budget.update(context, { paused: true });
  const { conversationId } = f.target;
  const automatic = await f.conversations.deliver(context, {
    conversationId,
    clientMessageId: 'automatic',
    text: 'Check the release',
    wake: 'now',
    trigger: { kind: 'event', sourceId: 'release', summary: 'Check' },
  });
  const service = createTaskConfirmationService(f.storage, f.conversations);
  await service.respond(context, f.task.taskId, f.reply);
  const { turn: human } = await f.conversations.send(context, {
    conversationId,
    clientMessageId: 'direct',
    text: 'Show my notes',
  });
  await t.waitFor(async () =>
    assert.equal(
      (await f.conversations.snapshot(context)).turns.find((item) => item.turnId === human.turnId)
        ?.state,
      'succeeded',
    ),
  );
  await f.reopen();
  const snapshot = await f.conversations.snapshot(context);
  const decision = snapshot.turns.find(
    (item) => item.turnId !== automatic.turn.turnId && item.turnId !== human.turnId,
  );
  assert.equal(decision.reason, 'background_paused_by_user');
  await exhaustBudget(f.storage, context);
  await budget.update(context, { paused: false });
  await f.conversations.resume(context);
  await t.waitFor(async () => {
    const { turns } = await f.conversations.snapshot(context);
    assert.equal(turns.length, 3);
    assert.equal(turns.find((item) => item.turnId === decision.turnId).state, 'succeeded');
    assert.equal(
      turns.find((item) => item.turnId === automatic.turn.turnId).reason,
      'background_budget_exhausted',
    );
  });
});

for (const entry of ['main', 'goal', 'accepted steer']) {
  test(
    'a missing output for a verified user input survives restart at the quota limit: ' + entry,
    async (t) => {
      let budget, initial;
      let steered = false;
      const sources = [];
      const requests = [];
      const f = await fixture(t, (storage) => {
        budget = createBackgroundBudgetService({ storage, usage: storage.stats.usage });
        const execution = createDebugExecution(storage, 0);
        return {
          context: {
            async compile(ctx, input) {
              sources.push(currentModelUsageSource(ctx));
              const pack = await debugContext.compile(ctx, input);
              return { ...pack, runtime: { toolNames: ['request_output'] } };
            },
          },
          execution: {
            ...execution,
            async submit(ctx, request) {
              requests.push(request.trigger);
              const update = await execution.submit(ctx, request);
              initial ??= update;
              return update;
            },
            canSteerCurrent: async () => true,
            steer: async () => ({ status: 'accepted' }),
            async reconcile(ctx, runId) {
              if (entry === 'accepted steer' && requests.length === 1 && !steered) return initial;
              return execution.reconcile(ctx, runId);
            },
          },
          canStartBackground: budget.checkAdmission,
          pollIntervalMs: 20,
        };
      });
      const { conversationId } = entry === 'goal' ? f.target : await f.conversations.main(context);
      const turns = async () => (await f.conversations.snapshot(context, conversationId)).turns;
      const input = { conversationId, clientMessageId: 'question', text: 'What changed?' };
      if (entry === 'accepted steer') {
        await f.conversations.deliver(context, {
          conversationId,
          clientMessageId: 'automatic',
          text: 'Review the changes',
          trigger: { kind: 'event', sourceId: 'automatic', summary: 'Scheduled review' },
          wake: 'now',
        });
        await t.waitFor(async () => assert.equal((await turns())[0].state, 'running'));
      }
      await exhaustBudget(f.storage, context);
      const { cycleStart } = await budget.update(context, { paused: true });
      if (entry === 'accepted steer') {
        const receipt = await f.conversations.deliver(context, { ...input, wake: 'now' });
        assert.equal(receipt.message.steering.receipt.status, 'accepted');
        steered = true;
      } else {
        await f.conversations.send(context, input);
      }
      await t.waitFor(async () =>
        assert.equal((await turns())[1]?.reason, 'background_paused_by_user'),
      );
      assert.equal(requests.length, 1);
      await f.reopen();
      await f.conversations.resume(context);
      assert.equal((await turns())[1].reason, 'background_paused_by_user');
      await budget.update(context, { paused: false });
      await Promise.all([f.conversations.resume(context), f.conversations.resume(context)]);
      await t.waitFor(async () => assert.equal((await turns())[1].state, 'succeeded'));
      await f.reopen();
      await f.conversations.resume(context);
      assert.equal((await turns()).length, 2);
      assert.equal(requests.length, 2);
      assert.equal(requests[1].kind, 'platform');
      assert.equal(requests[1].sourceId, 'hh.reply-reminder');
      assert.equal(requests[1].userAction, 'reply_reminder');
      assert.ok(goalContactDenial(true, requests[1]));
      assert.equal(sources.at(-1), 'user');
      assert.equal(sources[0], entry === 'accepted steer' ? 'background' : 'user');
      assert.equal((await budget.snapshot(context)).pausedThisCycle, false);
      assert.equal(await budget.claimPauseNotification(context, cycleStart), false);
    },
  );
}

for (const direct of [false, true]) {
  test(
    'a reply reminder excludes a steer that may run next turn (direct: ' + direct + ')',
    async (t) => {
      let running,
        finish = false;
      const f = await fixture(t, (storage) => {
        const execution = createDebugExecution(storage, 0);
        return {
          context: {
            async compile(ctx, input) {
              const pack = await debugContext.compile(ctx, input);
              return { ...pack, runtime: { toolNames: ['request_output'] } };
            },
          },
          execution: {
            ...execution,
            async submit(ctx, request) {
              running = await execution.submit(ctx, request);
              return running;
            },
            canSteerCurrent: async () => true,
            steer: async () => ({
              status: 'accepted',
              disposition: 'current-or-next-turn',
              nativeInputId: 'native',
            }),
            reconcile: (ctx, runId) =>
              finish ? execution.reconcile(ctx, runId) : Promise.resolve(running),
          },
          pollIntervalMs: 20,
        };
      });
      const { conversationId } = await f.conversations.main(context);
      const snapshot = () => f.conversations.snapshot(context, conversationId);
      await f.conversations.deliver(context, {
        conversationId,
        clientMessageId: 'first',
        text: 'Original task',
        wake: 'now',
        ...(!direct && { trigger: { kind: 'event', sourceId: 'event', summary: 'Check' } }),
      });
      await t.waitFor(async () => assert.equal((await snapshot()).turns[0].state, 'running'));
      const message = await f.conversations.steer(context, {
        conversationId,
        runId: running.runId,
        clientMessageId: 'steer',
        text: 'Follow up tomorrow',
      });
      assert.equal(message.steering.receipt.disposition, 'current-or-next-turn');
      finish = true;
      await t.waitFor(async () => assert.equal((await snapshot()).turns[0].state, 'succeeded'));
      const { messages, turns } = await snapshot();
      assert.equal(turns.length, direct ? 2 : 1);
      if (direct) {
        const reminder = messages.find((m) => m.replyToRunId === turns[0].runId);
        assert.match(reminder.text, /Original task/);
        assert.doesNotMatch(reminder.text, /Follow up tomorrow/);
      }
    },
  );
}

for (const extra of ['none', 'earlier event', 'second decision', 'later event']) {
  test(
    'a legacy reply reminder selected for a paused Goal checks its own quota after a task decision (extra: ' +
      extra +
      ')',
    (t) => checkPausedGoal(t, extra),
  );
}

async function checkPausedGoal(t, extra) {
  let budget;
  let denials = 0;
  const submitted = [];
  const deniedRequests = new Set();
  const f = await fixture(t, (storage) => {
    budget = createBackgroundBudgetService({ storage, usage: storage.stats.usage });
    const execution = createDebugExecution(storage, 0);
    return {
      execution: {
        ...execution,
        submit(ctx, request) {
          submitted.push(request.trigger?.sourceId ?? 'direct');
          return execution.submit(ctx, request);
        },
      },
      context: {
        async compile(ctx, input) {
          // The direct turn finishes without using the available output tool.
          const pack = await debugContext.compile(ctx, input);
          return { ...pack, runtime: { toolNames: ['request_output'] } };
        },
      },
      goalState: async (ctx, id) => (await storage.goals.get(ctx.scope, id)).state,
      async canStartBackground(ctx, mode) {
        const admission = await budget.checkAdmission(ctx, mode);
        if (admission.reason === 'background_budget_exhausted') {
          deniedRequests.add(ctx.requestId);
          denials++;
        }
        return admission;
      },
      pollIntervalMs: 20,
    };
  });
  await exhaustBudget(f.storage, context);
  const { cycleStart } = await budget.update(context, { paused: true });
  const { conversationId } = f.target;
  const event = () =>
    f.conversations.deliver(context, {
      conversationId,
      clientMessageId: 'event',
      text: 'Check',
      wake: 'now',
      trigger: { kind: 'event', sourceId: 'automatic', summary: 'Check' },
    });
  if (extra === 'earlier event') await event();
  const decisions = createTaskConfirmationService(f.storage, f.conversations);
  const receipt = await decisions.respond(context, f.task.taskId, f.reply);
  assert.equal(receipt.delivery, 'delivered');
  const ids = ['task-confirmation:' + f.reply.confirmationId];
  if (extra === 'second decision') {
    ids.push(...(await queueDecisions(f, 1, f.goal)));
    await decisions.flush(context);
  }
  const snapshot = () => f.conversations.snapshot(context, conversationId);
  const turns = async () => (await snapshot()).turns;
  const deferred = await turns();
  for (const turn of deferred) assert.equal(turn.reason, 'background_paused_by_user');
  const changeGoal = async (goal, state) => {
    const result = await f.storage.goals.update(context.scope, {
      goalId: goal.goalId,
      expectedRevision: goal.revision,
      patch: { state },
    });
    assert.equal(result.status, 'updated');
    return result.goal;
  };
  const paused = await changeGoal(f.goal, 'paused');
  const chat = { ...context, requestId: 'direct-chat' };
  const { turn: direct } = await f.conversations.send(chat, {
    conversationId,
    clientMessageId: 'direct',
    text: 'Show the note',
  });
  const byId = async (id) => (await turns()).find((turn) => turn.turnId === id);
  await t.waitFor(async () => assert.equal((await turns()).length, deferred.length + 2), {
    timeout: 5000,
  });
  assert.equal((await byId(direct.turnId)).state, 'succeeded');
  const reminder = (await turns()).find(
    (turn) =>
      direct.turnId !== turn.turnId && !deferred.some((item) => item.turnId === turn.turnId),
  );
  await t.waitFor(
    async () => assert.equal((await byId(reminder.turnId)).reason, 'background_paused_by_user'),
    { timeout: 5000 },
  );
  // Simulate a durable reminder written before attribution was recorded.
  // Its source ID alone must never change its quota or notification behavior.
  await f.conversations.close();
  await f.storage.transaction(context, async (tx) => {
    const row = await tx.get('conversation-work', reminder.turnId);
    assert.equal(row.value.trigger.sourceId, 'hh.reply-reminder');
    delete row.value.trigger.userAction;
    await tx.put('conversation-work', {
      id: reminder.turnId,
      expectedRevision: row.revision,
      value: row.value,
    });
  });
  await f.reopen();
  await f.conversations.resume(context);
  // This arrival is behind the eligible reply and the initial candidate is already clean.
  if (extra === 'later event') deferred.push((await event()).turn);
  assert.equal((await budget.snapshot(context)).pausedThisCycle, false);
  await budget.update(context, { paused: false });
  await t.waitFor(
    async () => assert.equal((await byId(reminder.turnId)).reason, 'background_budget_exhausted'),
    { timeout: 5000 },
  );
  assert.deepEqual([...deniedRequests], [chat.requestId]);
  assert.equal((await byId(reminder.turnId)).state, 'queued');
  const cursor = (await snapshot()).cursor;
  const previousDenials = denials;
  await t.waitFor(() => assert.ok(denials >= previousDenials + 2), { timeout: 5000 });
  assert.equal((await snapshot()).cursor, cursor, 'polling must not rewrite an unchanged pause');
  await f.conversations.close();
  const reader = createRuntimeConversationService({
    storage: f.storage,
    runtimeProfileId: 'test',
    runtimes: {
      list: () => [
        { profileId: 'test', kind: 'codex', hostId: 'local', defaultPermission: 'auto' },
      ],
      close: async () => {},
    },
  });
  try {
    const view = await reader.chat.get(context, conversationId);
    assert.equal(view.backgroundPause?.reason, 'background_budget_exhausted');
    assert.equal(view.backgroundPauseReason, 'background_budget_exhausted');
  } finally {
    await reader.close();
  }
  await f.reopen();
  for (const item of deferred) {
    const turn = await byId(item.turnId);
    assert.equal(turn.state, 'queued');
    assert.equal(turn.backgroundPause, undefined);
  }
  assert.deepEqual(submitted, ['direct']);
  assert.equal(await budget.claimPauseNotification(context, cycleStart), true);
  assert.equal(await budget.claimPauseNotification(context, cycleStart), false);

  await changeGoal(paused, 'active');
  await f.conversations.resume(context);
  await t.waitFor(
    async () =>
      assert.equal(
        (await turns()).filter((turn) => turn.state === 'succeeded').length,
        ids.length + 1,
      ),
    {
      timeout: 5000,
    },
  );
  assert.deepEqual(submitted, ['direct', ...ids]);
  assert.equal((await byId(reminder.turnId)).reason, 'background_budget_exhausted');
  await budget.update(context, { limit: 200_000_000 });
  await t.waitFor(
    async () => assert.ok((await turns()).every((turn) => turn.state === 'succeeded')),
    {
      timeout: 5000,
    },
  );
  const background = ['hh.reply-reminder'];
  if (extra === 'earlier event') background.unshift('automatic');
  if (extra === 'later event') background.push('automatic');
  assert.deepEqual(submitted, ['direct', ...ids, ...background]);
  assert.equal((await turns()).length, deferred.length + 2);
}

test('a saved decision waits for its own Run and background events cannot steer it', async (t) => {
  const sources = [];
  const f = await fixture(t, (storage) => ({
    context: {
      compile(ctx, input) {
        sources.push(currentModelUsageSource(ctx));
        if (input.runTrigger?.kind === 'platform')
          assert.ok(goalContactDenial(true, input.runTrigger));
        return debugContext.compile(ctx, input);
      },
    },
    execution: {
      ...createDebugExecution(storage, 60000),
      canSteerCurrent: async () => true,
      steer: async () => ({ status: 'accepted' }),
    },
    pollIntervalMs: 20,
  }));
  const { conversationId } = f.target;
  const event = {
    conversationId,
    clientMessageId: 'first',
    text: 'Check now',
    wake: 'now',
    trigger: { kind: 'event', sourceId: 'event', summary: 'Check' },
  };
  const { turn: first } = await f.conversations.deliver(context, event);
  const snapshot = () => f.conversations.snapshot(context);
  await t.waitFor(async () => assert.equal((await snapshot()).turns[0]?.state, 'running'));
  await createTaskConfirmationService(f.storage, f.conversations).respond(
    context,
    f.task.taskId,
    f.reply,
  );
  const queued = (await snapshot()).turns.find((item) => item.turnId !== first.turnId);
  assert.equal(queued.state, 'queued');
  await f.conversations.cancelTurn(context, conversationId, first.turnId);
  const running = () =>
    snapshot().then((result) => result.turns.find((item) => item.turnId === queued.turnId));
  await t.waitFor(async () => assert.equal((await running()).state, 'running'));
  const { runId } = await running();
  assert.deepEqual(await f.conversations.eventDeliveryAdmission(context, conversationId), {
    status: 'deferred',
  });
  await assert.rejects(
    f.conversations.deliver(context, {
      ...event,
      clientMessageId: 'stale',
      eventAdmission: { runId },
    }),
    /event_target_busy/,
  );
  const edit = { title: 'Revised' };
  await notifyGoalEdit(
    f.conversations,
    context,
    f.goal,
    'goals_edit',
    { patch: edit },
    { ...f.goal, ...edit },
  );
  const addition = (await snapshot()).messages.find((item) => item.steering);
  assert.equal(addition.steering.runId, runId);
  assert.equal(addition.steering.receipt.status, 'accepted');
  assert.equal(addition.displayText, '');
  assert.deepEqual(sources, ['background', 'user', 'user']);
  assert.equal(
    (await f.conversations.deliver(context, { ...event, clientMessageId: 'second' })).status,
    'queued',
  );
});

async function queueDecisions(f, count, owner) {
  const ids = [];
  for (let i = 0; i < count; i++) {
    const goal =
      owner ??
      (await f.storage.goals.create(context.scope, {
        ownerPrincipalId: context.principalId,
        homeConversationId: 'main',
        title: 'Goal ' + i,
        description: 'Check',
        kind: 'outcome',
      }));
    const { task } = await f.storage.tasks.create(context.scope, {
      owner: { goalId: goal.goalId },
      title: 'Review ' + i,
      description: 'Review',
    });
    const waiting = await f.storage.tasks.update(context.scope, {
      taskId: task.taskId,
      expectedRevision: 1,
      patch: { confirmation: material },
    });
    const saved = await f.storage.tasks.respondConfirmation(context.scope, {
      taskId: task.taskId,
      principalId: context.principalId,
      expectedRevision: waiting.task.revision,
      confirmationId: waiting.task.confirmation.confirmationId,
      decision: 'approve',
      feedback: '',
    });
    ids.push('task-confirmation:' + saved.receipt.confirmationId);
  }
  return ids;
}

test('an uncertain decision steer retains its source after restart and a late rejection', async (t) => {
  let available = false,
    attempt;
  const f = await fixture(t, (storage) => ({
    context: debugContext,
    execution: {
      ...createDebugExecution(storage, 60000),
      canSteerCurrent: async () => true,
      async steer(_ctx, runId, _text, _pack, options) {
        attempt = { ...options, runId };
        return { status: 'unknown' };
      },
    },
    pollIntervalMs: 20,
    async canStartBackground(_ctx, mode) {
      if (!available) throw Error('Cannot read pause configuration');
      return mode === 'pause_only';
    },
  }));
  const decisions = createTaskConfirmationService(f.storage, f.conversations);
  await decisions.respond(context, f.task.taskId, f.reply);
  const snapshot = () => f.conversations.snapshot(context);
  const [first] = (await snapshot()).turns;
  assert.equal(first.reason, 'background_budget_unavailable');
  available = true;
  await t.waitFor(async () => assert.equal((await snapshot()).turns[0].state, 'running'));
  await queueDecisions(f, 1, f.goal);
  await decisions.flush(context);
  assert.equal(
    (await snapshot()).messages.find((m) => m.steering).steering.receipt.status,
    'unknown',
  );
  await f.reopen();
  await f.conversations.resume(context);
  await createTaskConfirmationService(f.storage, f.conversations).flush(context);
  assert.equal((await snapshot()).turns.length, 1);
  const rejection = {
    conversationId: f.target.conversationId,
    ...attempt,
    receipt: { status: 'not_supported' },
  };
  await f.conversations.applySteerReceipt(context, rejection);
  await f.conversations.applySteerReceipt(context, rejection);
  await f.conversations.cancelTurn(context, f.target.conversationId, first.turnId);
  await t.waitFor(async () => {
    const { turns } = await snapshot();
    assert.equal(turns.length, 2);
    assert.equal(turns.find((turn) => turn.turnId !== first.turnId).state, 'running');
  });
});

test('a failed confirmation does not strand other decisions and restart retries only pending work', async (t) => {
  const f = await fixture(t);
  const ids = await queueDecisions(f, 5);
  const attempts = [];
  const service = createTaskConfirmationService(f.storage, {
    ...f.conversations,
    deliver: async (ctx, input) => {
      attempts.push(input.clientMessageId);
      if (input.clientMessageId === ids[0]) throw Error('unavailable');
      return f.conversations.deliver(ctx, input);
    },
  });
  await assert.rejects(service.flush(context), /unavailable/);
  assert.deepEqual(new Set(attempts), new Set(ids));
  assert.equal((await f.conversations.snapshot(context)).turns.length, 4);
  await f.reopen();
  const resumed = createTaskConfirmationService(f.storage, f.conversations);
  const send = t.mock.method(f.conversations, 'deliver');
  await resumed.flush(context);
  assert.deepEqual(
    send.mock.calls.map((c) => c.arguments[1].clientMessageId),
    [ids[0]],
  );
  assert.equal((await f.conversations.snapshot(context)).turns.length, 5);
});

test('a held conversation allows other decisions to resume with bounded concurrency', async (t) => {
  const f = await fixture(t);
  const ids = await queueDecisions(f, 10);
  const gate = Promise.withResolvers();
  let active = 0,
    peak = 0;
  const calls = [];
  const service = createTaskConfirmationService(f.storage, {
    ...f.conversations,
    deliver: async (ctx, input) => {
      active++;
      peak = Math.max(peak, active);
      calls.push(input.clientMessageId);
      try {
        if (input.clientMessageId === ids[0]) await gate.promise;
        return await f.conversations.deliver(ctx, input);
      } finally {
        active--;
      }
    },
  });
  const work = Promise.all([service.flush(context), service.flush(context)]);
  try {
    await t.waitFor(
      async () => assert.equal((await f.conversations.snapshot(context)).turns.length, 9),
      { timeout: 5000 },
    );
    assert.ok(peak <= 4);
  } finally {
    gate.resolve();
    await work;
  }
  assert.equal(calls.length, 10);
  assert.equal((await f.conversations.snapshot(context)).turns.length, 10);
});

test('a late scheduled retry cannot redeliver a receipt settled by a concurrent flush', async (t) => {
  const f = await fixture(t);
  const callbacks = [];
  let calls = 0;
  const service = createTaskConfirmationService(
    f.storage,
    {
      ...f.conversations,
      deliver: async (ctx, input) => {
        if (++calls === 1) throw Error('retry');
        return f.conversations.deliver(ctx, input);
      },
    },
    { onPending: (_ctx, _key, retry) => callbacks.push(retry) },
  );
  assert.equal((await service.respond(context, f.task.taskId, f.reply)).delivery, 'pending');
  assert.equal(callbacks.length, 1);
  await service.flush(context);
  await Promise.all([callbacks[0](), callbacks[0]()]);
  assert.equal(calls, 2);
  assert.equal((await f.conversations.snapshot(context)).turns.length, 1);
});

test('recovery preserves order in one conversation and does not dispatch under another principal', async (t) => {
  const f = await fixture(t);
  const ids = await queueDecisions(f, 6, f.goal);
  const sent = [];
  let active = 0,
    peak = 0;
  const service = createTaskConfirmationService(f.storage, {
    ...f.conversations,
    deliver: async (ctx, input) => {
      peak = Math.max(peak, ++active);
      try {
        const r = await f.conversations.deliver(ctx, input);
        sent.push(input.clientMessageId);
        return r;
      } finally {
        active--;
      }
    },
  });
  await service.flush({ ...context, principalId: 'other' });
  assert.equal(sent.length, 0);
  await service.flush(context);
  assert.deepEqual(sent, ids);
  assert.equal(peak, 1);
});

test('an overlapping recovery does not repeat the original decision delivery', async (t) => {
  const f = await fixture(t);
  const start = Promise.withResolvers(),
    release = Promise.withResolvers();
  let calls = 0;
  const service = createTaskConfirmationService(f.storage, {
    ...f.conversations,
    deliver: async (ctx, input) => {
      calls++;
      start.resolve();
      await release.promise;
      return f.conversations.deliver(ctx, input);
    },
  });
  const work = service.respond(context, f.task.taskId, f.reply);
  await start.promise;
  const flush = service.flush(context);
  release.resolve();
  await flush;
  assert.equal((await work).delivery, 'delivered');
  assert.equal(calls, 1);
});

for (const mode of ['saved', 'direct', 'exhausted']) {
  const direct = mode !== 'saved';
  test(
    'a pending native steer does not block ' +
      (direct ? 'another confirmation request' : 'another saved decision') +
      (mode === 'exhausted' ? ' at the quota limit' : ''),
    { timeout: 20000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'hh-confirmation-steer-'));
      const storage = await openSqliteStorage({ dataRoot: root });
      const gate = Promise.withResolvers();
      let steering = 0;
      const token = 'synthetic-confirmation-fixture-token';
      const scope = { tenantId: 'test', accountId: 'owner', agentId: 'default' };
      const service = await startRuntimeService(
        readConfig(
          {},
          {
            version: 1,
            logLevel: 'silent',
            gateway: { port: 0 },
            storage: { dataRoot: root },
            accounts: [{ tenantId: scope.tenantId, accountId: scope.accountId, token }],
            agent: { config: { workspaceRoot: join(root, 'agents') } },
          },
        ),
        {
          storage,
          context: debugContext,
          execution: {
            ...createDebugExecution(storage, 60000),
            canSteerCurrent: async () => true,
            async steer() {
              steering++;
              await gate.promise;
              return { status: 'accepted' };
            },
          },
        },
      );
      t.after(async () => {
        gate.resolve();
        await service.stop();
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      });
      const gateway = createGatewayClient({ baseUrl: service.url, token });
      const client = createChatClient({
        request: (path, method = 'GET', body) => gateway.request(method, path, body),
      });
      const a = await client.followGoal({ title: 'A', description: 'Running' });
      const b = await client.followGoal({ title: 'B', description: 'Idle' });
      const decision = async (goal, title) => {
        const { task } = await storage.tasks.create(scope, {
          owner: { goalId: goal.goalId },
          worker: 'agent',
          title,
          description: 'Verify',
        });
        const { task: waiting } = await storage.tasks.update(scope, {
          taskId: task.taskId,
          expectedRevision: task.revision,
          patch: { confirmation: material },
        });
        return {
          taskId: task.taskId,
          reply: {
            confirmationId: waiting.confirmation.confirmationId,
            expectedRevision: waiting.revision,
            decision: 'approve',
            feedback: '',
          },
        };
      };
      const first = await decision(a, 'start');
      const next = await decision(a, 'steer');
      const other = await decision(b, 'independent');
      const later = direct ? undefined : await decision(a, 'saved during recovery');
      const confirm = ({ taskId, reply }) => client.confirmTask(taskId, reply);
      const principalId = scope.accountId;
      const pending = async () =>
        (await storage.tasks.pendingConfirmations(scope, principalId)).map((x) => x.taskId);
      if (mode === 'exhausted') {
        await exhaustBudget(storage, { ...context, scope, principalId });
        assert.equal((await client.backgroundBudget()).allowed, false);
      }
      await confirm(first);
      const running = () =>
        storage.transaction({ ...context, scope, principalId }, async (tx) => {
          const rows = await tx.list('conversation-work', { limit: 20 });
          return rows.items.some(
            ({ value }) =>
              value.clientMessageId === 'task-confirmation:' + first.reply.confirmationId &&
              value.phase === 'submitted' &&
              value.view.state === 'running',
          );
        });
      await t.waitFor(async () => assert.equal(await running(), true), { timeout: 5000 });
      if (!direct) {
        // Two durable decisions awaiting the normal recovery scan during authentication.
        for (const { taskId, reply } of [next, other])
          await storage.tasks.respondConfirmation(scope, { taskId, principalId, ...reply });
        assert.deepEqual(await pending(), [next.taskId, other.taskId]);
      }
      const work = direct ? confirm(next) : client.goals();
      let second;
      try {
        await t.waitFor(() => assert.equal(steering, 1), { timeout: 5000 });
        if (direct) second = confirm(other);
        await t.waitFor(
          async () => {
            assert.equal((await storage.tasks.get(scope, other.taskId)).state, 'in_progress');
            assert.deepEqual(await pending(), [next.taskId]);
          },
          { timeout: 5000 },
        );
        if (later) {
          // A second authenticated request must return and request another pass.
          const { taskId, reply } = later;
          await storage.tasks.respondConfirmation(scope, { taskId, principalId, ...reply });
          let returned = false;
          second = client.goals().then(() => {
            returned = true;
          });
          await t.waitFor(() => assert.equal(returned, true), { timeout: 5000 });
        }
      } finally {
        gate.resolve();
        await Promise.all([work, second]);
      }
      assert.equal(steering, direct ? 1 : 2);
      assert.deepEqual(await pending(), []);
    },
  );
}
