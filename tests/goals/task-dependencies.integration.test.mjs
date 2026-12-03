import { testDirectory } from '../support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSqliteStorage } from '../../packages/storage/dist/index.js';

const goalInput = {
  ownerPrincipalId: 'synthetic-user',
  homeConversationId: 'synthetic-chat',
  title: 'Release',
  description: 'Track the release',
  kind: 'outcome',
  rules: ['a', 'b', 'c', 'd'],
  doneWhen: ['Production is live'],
};
async function fixture(t) {
  const root = await testDirectory('hh-goal-work-');
  const storage = await openSqliteStorage({ dataRoot: root });
  t.after(() => storage.close());
  return { root, storage };
}

test('Dependency edits reject transitive cycles and invalid links; reopening blocks again', async (t) => {
  const { storage } = await fixture(t);
  const goal = await storage.goals.create(testScope, goalInput);
  const otherGoal = await storage.goals.create(testScope, goalInput);
  const create = async (dependsOn = []) =>
    (
      await storage.tasks.create(testScope, {
        owner: { goalId: goal.goalId },
        title: 'T',
        description: 'D',
        dependsOn,
      })
    ).task;
  const edit = async (task, patch) =>
    storage.tasks.update(testScope, {
      taskId: task.taskId,
      expectedRevision: (await storage.tasks.get(testScope, task.taskId)).revision,
      patch,
    });
  const a = await create();
  const b = await create([a.taskId]);
  const c = await create([b.taskId]);
  const { task: foreign } = await storage.tasks.create(testScope, {
    owner: { goalId: otherGoal.goalId },
    title: 'F',
    description: 'D',
  });
  for (const dependsOn of [[c.taskId], [foreign.taskId], ['missing'], [b.taskId, b.taskId]])
    assert.deepEqual(await edit(a, { dependsOn }), { status: 'invalid_dependency' }, dependsOn);
  assert.deepEqual((await storage.tasks.get(testScope, a.taskId)).dependsOn, []);
  await edit(a, { state: 'done' });
  assert.deepEqual((await storage.tasks.get(testScope, b.taskId)).blockedBy, []);
  await edit(a, { state: 'open' });
  assert.deepEqual((await storage.tasks.get(testScope, b.taskId)).blockedBy, [a.taskId]);
  const listed = await storage.tasks.list(testScope, goal.goalId, { limit: 20 });
  assert.deepEqual(listed.items.find((task) => task.taskId === b.taskId).blockedBy, [a.taskId]);
  const cleared = await edit(b, { dependsOn: [] });
  assert.deepEqual([cleared.task.dependsOn, cleared.task.blockedBy], [[], []]);
});

test('Progress is durable, scoped and deduplicated across connections; paging loses no records', async (t) => {
  const { root, storage } = await fixture(t);
  const other = await openSqliteStorage({ dataRoot: root });
  t.after(() => other.close());
  const goal = await storage.goals.create(testScope, goalInput);
  const input = {
    subject: { type: 'goal', id: goal.goalId },
    operationId: 'op-1',
    summary: 'Found blocker',
    content: 'Missing config',
    actor: { type: 'agent', id: 'synthetic-agent' },
    runId: 'synthetic-run',
    evidenceRefs: ['artifact:report'],
  };
  const results = await Promise.all([
    storage.goalProgress.append(testScope, input),
    other.goalProgress.append(testScope, input),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['created', 'duplicate']);
  assert.equal(results[0].progress.progressId, results[1].progress.progressId);
  assert.deepEqual(
    await storage.goalProgress.append(
      { tenantId: 'default', accountId: 'other', agentId: 'default' },
      input,
    ),
    {
      status: 'not_found',
    },
  );
  await storage.goalProgress.append(testScope, {
    published: true,
    ...input,
    operationId: 'op-2',
    summary: 'Follow-up',
  });
  await storage.goalProgress.append(testScope, {
    published: true,
    ...input,
    operationId: 'op-3',
    summary: 'Resolved',
  });
  const page1 = await storage.goalProgress.list(
    testScope,
    { type: 'goal', id: goal.goalId },
    { limit: 2 },
  );
  const page2 = await storage.goalProgress.list(
    testScope,
    { type: 'goal', id: goal.goalId },
    {
      limit: 2,
      cursor: page1.nextCursor,
    },
  );
  assert.equal(new Set([...page1.items, ...page2.items].map((u) => u.progressId)).size, 3);
  assert.equal(page2.nextCursor, undefined);
  assert.deepEqual(
    (
      await storage.goalProgress.list(
        { tenantId: 'default', accountId: 'other', agentId: 'default' },
        { type: 'goal', id: goal.goalId },
        { limit: 20 },
      )
    ).items,
    [],
  );
  assert.deepEqual(await storage.goals.get(testScope, goal.goalId), goal);
  await storage.close();
  await other.close();
  const reopened = await openSqliteStorage({ dataRoot: root });
  t.after(() => reopened.close());
  assert.equal(
    (await reopened.goalProgress.list(testScope, { type: 'goal', id: goal.goalId }, { limit: 20 }))
      .items.length,
    3,
  );
});

const testScope = { tenantId: 'default', accountId: 'default', agentId: 'default' };
