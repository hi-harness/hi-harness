import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { hh } from '../support/hh-cli.mjs';
import { testDirectory } from '../support/test-directory.mjs';

const scope = { tenantId: 'test', accountId: 'owner', agentId: 'default' };
const token = 'synthetic-planning-cli-fixture-token';

async function fixture(t, withRuntime = false) {
  const root = await testDirectory('hh-planning-cli-');
  const storage = await openSqliteStorage({ dataRoot: root });
  const runtimeConfigPath = join(root, 'runtime.json');
  const peer = fileURLToPath(
    new URL('../../packages/harness-adapter/tests/fixtures/acp-agent.mjs', import.meta.url),
  );
  const profile = {
    profileId: 'dsh',
    kind: 'dsh',
    cwd: root,
    command: process.execPath,
    commandArgs: [peer, 'deepseek-harness-acp'],
  };
  await writeFile(runtimeConfigPath, JSON.stringify({ profiles: withRuntime ? [profile] : [] }));
  const service = await startRuntimeService(
    readConfig(
      {},
      {
        version: 1,
        runtimeConfigPath,
        logLevel: 'silent',
        gateway: { port: 0 },
        storage: { dataRoot: root },
        accounts: [{ tenantId: scope.tenantId, accountId: scope.accountId, token }],
        agent: { config: { workspaceRoot: join(root, 'agents') } },
      },
    ),
    { storage },
  );
  t.after(() => service.stop());
  const run = (...args) => hh(service.url, token, args);
  const goal = await run(
    'goal',
    'create',
    '--title',
    'Friday release',
    '--description',
    'Track launch',
    '--rule',
    'Verify',
    '--rule',
    'Report',
  );
  return { run, goal, storage, url: service.url };
}

test('hh manages a goal and the same task across views, and sends to the goal conversation', async (t) => {
  const { run, goal, storage, url } = await fixture(t, true);
  const id = goal.goalId;
  assert.equal(goal.kind, 'ongoing');
  assert.deepEqual((await run('goal', 'show', id)).rules, ['Verify', 'Report']);
  assert.equal(
    (await run('goal', 'pause', id, '--revision', String(goal.revision))).state,
    'paused',
  );
  assert.equal((await run('goal', 'list')).items.find((g) => g.goalId === id).state, 'paused');
  assert.equal((await run('goal', 'resume', id)).state, 'active');

  const task = await run(
    'task',
    'add',
    '--goal',
    id,
    '--worker',
    'human',
    '--title',
    'Check',
    '--description',
    'Verify rollout',
  );
  assert.equal((await run('task', 'list')).items[0].taskId, task.taskId);
  assert.equal((await run('status')).needsMe, 1);
  assert.equal((await run('task', 'list', '--goal', id)).items[0].taskId, task.taskId);
  assert.equal((await run('task', 'list', '--view', 'agent')).items.length, 0);
  await assert.rejects(
    run('task', 'list', '--goal', id, '--view', 'human'),
    /either --goal or --view/,
  );
  const edited = await run('task', 'edit', task.taskId, '--title', 'Review');
  assert.equal(edited.title, 'Review');
  assert.equal(edited.description, task.description);
  await assert.rejects(
    run('task', 'done', task.taskId, '--revision', String(task.revision)),
    (error) => {
      assert.match(error.stderr, /409/);
      assert.ok(error.stderr.includes('"revision":' + edited.revision));
      return true;
    },
  );

  const gateway = createGatewayClient({ baseUrl: url, token, agentId: scope.agentId });
  const chat = createChatClient({
    request: (path, method = 'GET', body) => gateway.request(method, path, body),
  });
  // A fresh Goal must work with only the main selection, without desktop setup.
  const before = await run('status');
  await assert.rejects(
    run('runtime', 'use', 'dsh', '--model', 'fixture-alternate', '--permission', 'ask'),
    /does not support --permission/,
  );
  assert.deepEqual((await run('status')).main, before.main);
  const main = await run('runtime', 'use', 'dsh', '--model', 'fixture-alternate');
  const expected = await chat.goalConversationInfo(id);
  assert.notEqual(expected.conversationId, main.conversationId);
  const receipt = await run(
    'chat',
    'send',
    '--goal',
    id,
    '--text',
    'Read the fixture',
    '--wait-seconds',
    '0',
  );
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.conversationId, expected.conversationId);
  const pending = await t.waitFor(
    async () => {
      const current = await run('chat', 'pending', '--goal', id);
      assert.equal(current.status, 'awaiting_approval');
      assert.equal(current.approvals.length, 1);
      return current;
    },
    { timeout: 10000, interval: 100 },
  );
  const approvalId = pending.approvals[0].id;
  const active = await run('chat', 'run', pending.runId, '--goal', id);
  assert.equal(active.status, 'awaiting_approval');
  assert.equal(active.trigger.messageId, receipt.messageId);
  assert.ok(active.steps.some((step) => step.name === 'Read file' && step.status === 'pending'));
  await assert.rejects(
    chat.respondApproval(receipt.conversationId, approvalId, 'allow', 'old-run'),
    { status: 409 },
  );
  await chat.respondApproval(receipt.conversationId, approvalId, 'allow', pending.runId);
  await t.waitFor(
    async () => {
      const snapshot = await chat.get(receipt.conversationId);
      assert.equal(snapshot.status, 'succeeded');
      assert.equal(snapshot.model.id, 'fixture-alternate');
    },
    { timeout: 10000 },
  );
  const newest = await run('chat', 'history', '--goal', id, '--limit', '1');
  assert.equal(newest.conversationId, receipt.conversationId);
  // The last physical row can be hidden. Even an empty page needs a cursor.
  assert.ok(newest.nextBefore);
  const previous = await run(
    'chat',
    'history',
    '--conversation',
    receipt.conversationId,
    '--before',
    String(newest.nextBefore),
  );
  const messages = [...previous.items, ...newest.items];
  assert.deepEqual(
    messages.map((item) => item.text),
    ['Read the fixture', 'Fixture alternate response one'],
  );
  const [question] = messages;
  assert.equal(question.messageId, receipt.messageId);
  assert.equal(question.requestId, receipt.requestId);
  assert.equal(question.runId, pending.runId);
  assert.equal(question.runStatus, 'succeeded');
  assert.ok(previous.runs.some((item) => item.runId === question.runId && item.toolCalls > 0));
  const detail = await run('chat', 'run', question.runId, '--conversation', receipt.conversationId);
  assert.equal(detail.status, 'succeeded');
  assert.ok(detail.steps.some((step) => step.name === 'Read file' && step.status === 'succeeded'));
  assert.doesNotMatch(JSON.stringify(detail), /Read the fixture|Fixture alternate response/);
  await assert.rejects(run('chat', 'run', question.runId), /404/);
  await assert.rejects(run('chat', 'history', '--limit', '201'), /--limit/);
  await assert.rejects(run('chat', 'history', '--before', '-1'), /--before/);
  await storage.goalProgress.append(scope, {
    subject: { type: 'goal', id },
    operationId: 'publish-check',
    summary: 'Verified',
    content: 'Release report',
    actor: { type: 'agent', id: scope.accountId },
    meta: { version: 1, kind: 'update' },
  });
  const associated = await storage.goalProgress.append(scope, {
    subject: { type: 'goal', id },
    operationId: 'publish-task-check',
    summary: 'Check pending',
    content: 'The checksum still needs verification',
    actor: { type: 'agent', id: scope.accountId },
    meta: { version: 1, kind: 'risk', taskId: task.taskId },
  });
  assert.equal(associated.status, 'created');
  const combined = await run('goal', 'progress', id);
  assert.equal(combined.scopeApplied, 'all');
  assert.equal(combined.items.length, 2);
  assert.equal(
    combined.items.find((item) => item.progressId === associated.progress.progressId)?.content,
    'The checksum still needs verification',
  );
  const progress = await run('goal', 'progress', id, '--scope', 'goal_only');
  assert.equal(progress.scopeApplied, 'goal_only');
  assert.equal(progress.items.length, 1);
  assert.equal(progress.items[0].content, 'Release report');
  await assert.rejects(run('goal', 'progress', id, '--scope', 'other'), /--scope/);

  assert.equal((await run('task', 'done', task.taskId)).state, 'done');
  assert.equal((await run('task', 'list')).items.length, 0);
  assert.equal((await run('status')).needsMe, 0);
  assert.equal((await run('task', 'list', '--goal', id)).items[0].state, 'done');
  assert.equal((await run('goal', 'show', id)).state, 'active');

  const { task: standalone } = await storage.tasks.create(scope, {
    owner: { conversationId: goal.homeConversationId },
    worker: 'human',
    title: 'Notify colleagues',
    description: 'Send the report',
  });
  await assert.rejects(
    run('task', 'edit', standalone.taskId, '--title', 'Notify'),
    /Only goal tasks/,
  );
  assert.equal((await run('task', 'done', standalone.taskId)).state, 'done');
});

test('hh task confirm requires the reviewed proposal, revision and requested feedback', async (t) => {
  const { run, goal, storage } = await fixture(t);
  const task = await run(
    'task',
    'add',
    '--goal',
    goal.goalId,
    '--worker',
    'agent',
    '--title',
    'Check',
    '--description',
    'Verify rollout',
  );
  const id = task.taskId;
  await assert.rejects(run('task', 'done', id), /human tasks/);
  const proposal = {
    question: 'Start verification?',
    context: 'Ready to test',
    recommendation: 'Use staging',
    nextAction: 'Verify staging',
  };
  await storage.tasks.update(scope, {
    taskId: id,
    expectedRevision: task.revision,
    patch: { confirmation: { ...proposal, inputPrompt: 'Name the reviewer' } },
  });
  assert.equal((await run('task', 'list')).items[0].taskId, id);
  assert.equal((await run('status')).needsMe, 1);
  const pending = await run('task', 'show', id);
  assert.equal(pending.confirmation.inputPrompt, 'Name the reviewer');
  const approve = (...args) => run('task', 'confirm', id, '--decision', 'approve', ...args);
  const pin = [
    '--confirmation',
    pending.confirmation.confirmationId,
    '--revision',
    String(pending.revision),
  ];
  await assert.rejects(run('task', 'done', id), /task confirm/);
  await assert.rejects(approve(), /--confirmation/);
  await assert.rejects(approve(...pin), /--feedback/);
  await assert.rejects(
    approve(
      '--confirmation',
      pending.confirmation.confirmationId,
      '--revision',
      String(task.revision),
      '--feedback',
      'Alex',
    ),
    /Confirmation changed/,
  );
  await assert.rejects(
    approve(
      '--confirmation',
      'stale-proposal',
      '--revision',
      String(pending.revision),
      '--feedback',
      'Alex',
    ),
    /Confirmation changed/,
  );
  const receipt = await approve(...pin, '--feedback', 'Alex');
  assert.equal(receipt.decision, 'approve');
  assert.equal(receipt.feedback, 'Alex');
  const approved = await run('task', 'show', id);
  assert.equal(approved.state, 'in_progress');

  const { task: next } = await storage.tasks.update(scope, {
    taskId: id,
    expectedRevision: approved.revision,
    patch: { confirmation: proposal },
  });
  await assert.rejects(approve(...pin, '--feedback', 'Alex'), /Confirmation changed/);
  const revise = (...args) =>
    run(
      'task',
      'confirm',
      id,
      '--decision',
      'revise',
      '--confirmation',
      next.confirmation.confirmationId,
      '--revision',
      String(next.revision),
      ...args,
    );
  await assert.rejects(revise(), /--feedback/);
  assert.equal((await revise('--feedback', 'Include rollback criteria')).decision, 'revise');
});
