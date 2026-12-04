import { testDirectory } from '../support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

const scope = { tenantId: 'default', accountId: 'workspace-a', agentId: 'default' };
const otherScope = { tenantId: 'default', accountId: 'workspace-b', agentId: 'default' };
const input = {
  ownerPrincipalId: 'test-user',
  title: 'Release check',
  description: 'Verify the release',
  kind: 'outcome',
  homeConversationId: 'test-conversation',
  doneWhen: ['Release is live'],
  rules: ['Read only'],
};
async function fixture(t) {
  const root = await testDirectory('hh-goals-');

  return root;
}
function edit(goal, changes = {}) {
  const patch = { ...changes };
  for (const field of ['doneWhen', 'rules']) {
    if (Array.isArray(patch[field]))
      patch[field] = { replace: patch[field].map((text, index) => ({ number: index + 1, text })) };
  }
  if (!Object.keys(patch).length) patch.title = goal.title;
  return { goalId: goal.goalId, expectedRevision: goal.revision, patch };
}

test('Goal and its unique session survive reopen and remain workspace scoped', async (t) => {
  const dataRoot = await fixture(t);
  const first = await openSqliteStorage({ dataRoot });
  t.after(() => first.close());
  const goal = await first.goals.create(scope, input);
  assert.equal(goal.scope.tenantId, 'default');
  assert.equal(goal.state, 'active');
  assert.equal(goal.revision, 1);
  assert.equal(goal.generation, 1);
  assert.equal(goal.ownerPrincipalId, input.ownerPrincipalId);
  const session = await first.goals.getSession(scope, goal.goalId);
  assert.deepEqual(session, {
    goalId: goal.goalId,
    goalSessionId: goal.goalSessionId,
    planVersion: 0,
    checkpointVersion: 0,
    pendingEventIds: [],
    state: 'idle',
  });
  assert.equal(await first.goals.get(otherScope, goal.goalId), null);
  assert.equal(await first.goals.getSession(otherScope, goal.goalId), null);
  assert.deepEqual(await first.goals.update(otherScope, edit(goal)), { status: 'not_found' });
  await first.close();
  const reopened = await openSqliteStorage({ dataRoot });
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.goals.get(scope, goal.goalId), goal);
  assert.deepEqual(await reopened.goals.getSession(scope, goal.goalId), session);
});

test('stale updates cannot overwrite edits; only semantic edits advance generation', async (t) => {
  const dataRoot = await fixture(t);
  const first = await openSqliteStorage({ dataRoot });
  const second = await openSqliteStorage({ dataRoot });
  t.after(async () => {
    await first.close();
    await second.close();
  });
  const original = await first.goals.create(scope, input);
  const stale = await second.goals.get(scope, original.goalId);
  const renamed = await first.goals.update(scope, edit(original, { title: 'New title' }));
  assert.equal(renamed.status, 'updated');
  assert.equal(renamed.goal.revision, 2);
  assert.equal(renamed.goal.generation, 1);
  assert.deepEqual(
    await second.goals.update(scope, edit(stale, { description: 'Old description' })),
    {
      status: 'conflict',
    },
  );
  const revised = await second.goals.update(
    scope,
    edit(renamed.goal, { doneWhen: ['Production is live'] }),
  );
  assert.equal(revised.status, 'updated');
  assert.equal(revised.goal.generation, 2);
  assert.equal(revised.goal.revision, 3);
  assert.equal(revised.goal.goalSessionId, original.goalSessionId);
  assert.equal(revised.goal.createdAt, original.createdAt);
  assert.deepEqual(await first.goals.get(scope, original.goalId), revised.goal);
});
