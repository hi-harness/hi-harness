import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { taskConfirmationDisplay } from '../../packages/conversations/dist/task-confirmation-display.js';
import { createTaskConfirmationService } from '../../packages/goals/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { TaskConfirmationReplySchema } from '../../packages/contracts/dist/index.js';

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
async function fixture(t, confirmation = material) {
  const root = await mkdtemp(join(tmpdir(), 'hh-confirmation-'));
  let storage = await openSqliteStorage({ dataRoot: root });
  let conversations = createConversationService({
    storage,
    runtimeProfileId: 'test',
    authorizeDispatch: async () => {},
  });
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
      patch: { confirmation },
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
      conversations = createConversationService({
        storage,
        runtimeProfileId: 'test',
        authorizeDispatch: async () => {},
      });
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
test('lost delivery acknowledgement does not enqueue a second continuation after restart', async (t) => {
  const f = await fixture(t);
  const original = f.conversations;
  const service = createTaskConfirmationService(f.storage, {
    ...original,
    deliver: async (...args) => {
      await original.deliver(...args);
      throw new Error('reply lost');
    },
  });
  const result = await service.respond(context, f.task.taskId, f.reply);
  assert.equal(result.delivery, 'pending');
  await f.reopen();
  await createTaskConfirmationService(f.storage, f.conversations).flush(context);
  const snapshot = await f.conversations.snapshot(context);
  assert.equal(snapshot.turns.length, 1);
  const saved = snapshot.messages.find(
    (message) => message.sourceRef === 'task-confirmation:' + f.task.taskId,
  );
  assert.ok(saved, 'The original system message is persisted');
  assert.equal(saved.displayText, `任务「${f.task.title}」：确认并继续`);
  const copy = taskConfirmationDisplay(saved);
  assert.deepEqual(copy, { taskTitle: f.task.title, decision: 'approve', feedback: '' });
  assert.equal(taskConfirmationDisplay({ ...saved, role: 'user' }), undefined);
  assert.equal(
    taskConfirmationDisplay({ ...saved, text: 'older unstructured message' }),
    undefined,
  );
});
