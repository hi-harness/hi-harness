import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const scope = { tenantId: 'default', accountId: 'workspace-idemp', agentId: 'default' };
const context = {
  scope,
  principalId: 'owner-user',
  traceId: 'trace-idemp',
  requestId: 'req-idemp',
};

const baseGoalInput = {
  ownerPrincipalId: 'owner-user',
  title: 'Horizon Briefings & Insights',
  description: 'Curate cross-domain high-signal briefings and deep insights.',
  kind: 'ongoing',
  homeConversationId: 'main-conv',
  doneWhen: [],
  rules: ['Read living Spec first.'],
};

test('goals_publish_progress & goals_list_progress enforce goal-scoped idempotencyKey across runs and restarts', async (t) => {
  const dataRoot = await testDirectory('hh-progress-idemp-');
  let db = await openSqliteStorage({ dataRoot });
  t.after(() => db.close());

  const goalA = await db.goals.create(scope, baseGoalInput);
  const goalB = await db.goals.create(scope, { ...baseGoalInput, title: 'Secondary Goal' });

  let mediaResolveCalls = 0;
  const makeTools = () =>
    createGoalToolService(db, {
      resolveProgressMedia: async () => {
        mediaResolveCalls += 1;
        return {};
      },
      issuedEvidence: async () => true,
      taskOwner: async (_ctx, origin) => ({
        goalId: origin.conversationId === goalA.goalSessionId ? goalA.goalId : goalB.goalId,
      }),
    });

  const invoke = (name, input, runId, callId, goal = goalA) =>
    makeTools().invoke(context, {
      name,
      runId,
      callId,
      input,
      origin: { conversationId: goal.goalSessionId, runId },
    });

  const issueKey = 'hh-horizon:2026-12-23';

  // Missing receipt lookup returns { item: null }
  const missing = await invoke(
    'goals_list_progress',
    { goalId: goalA.goalId, idempotencyKey: issueKey },
    'run-0',
    'call-0',
  );
  assert.equal(missing.isError, false);
  assert.deepEqual(missing.output, { item: null });

  // First publish succeeds
  const payload = {
    goalId: goalA.goalId,
    kind: 'insight',
    emoji: '📰',
    summary: 'Grid storage LCOS crossed peaker parity while base-rate checks cut variance.',
    content: '**Brief**: 4h LCOS dropped 41%.\n**Method**: Anchor on reference classes first.',
    evidenceRefs: ['https://primary.example.org/energy/lcos-2026'],
    idempotencyKey: issueKey,
  };
  const first = await invoke('goals_publish_progress', payload, 'run-1', 'call-1');
  assert.equal(first.isError, false, JSON.stringify(first.output));
  assert.equal(first.output.status, 'created');
  assert.equal(first.output.used, 1);

  // Retry from a completely different run/call with identical payload returns duplicate + payloadUnchanged: true, without consuming quota
  const retry = await invoke('goals_publish_progress', payload, 'run-2', 'call-99');
  assert.equal(retry.isError, false, JSON.stringify(retry.output));
  assert.equal(retry.output.status, 'duplicate');
  assert.equal(retry.output.payloadUnchanged, true);
  assert.equal(retry.output.progress.progressId, first.output.progress.progressId);
  assert.equal(retry.output.used, 1);
  assert.equal(mediaResolveCalls, 0);

  // Retry with the same idempotencyKey but changed payload fails with conflict
  const conflict = await invoke(
    'goals_publish_progress',
    { ...payload, summary: 'Different summary text for the same idempotencyKey.' },
    'run-3',
    'call-1',
  );
  assert.equal(conflict.isError, true);
  assert.equal(conflict.output.error, 'conflict');

  // Cross-goal isolation: Goal B can use the exact same idempotencyKey independently in SQLite progress_op
  const goalBPublish = await invoke(
    'goals_publish_progress',
    { ...payload, goalId: goalB.goalId },
    'run-4',
    'call-1',
    goalB,
  );
  assert.equal(goalBPublish.isError, false, JSON.stringify(goalBPublish.output));
  assert.equal(goalBPublish.output.status, 'created');
  assert.notEqual(goalBPublish.output.progress.progressId, first.output.progress.progressId);

  // Mutual exclusion: idempotencyKey + dedupeEvidence rejected
  const badCombinePublish = await invoke(
    'goals_publish_progress',
    {
      ...payload,
      idempotencyKey: 'hh-horizon:2026-12-24',
      dedupeEvidence: ['mem-1', 'mem-2'],
    },
    'run-5',
    'call-1',
  );
  assert.equal(badCombinePublish.isError, true);
  assert.equal(badCombinePublish.output.error, 'invalid_input');

  // Mutual exclusion: progressId + idempotencyKey rejected on goals_list_progress
  const badCombineList = await invoke(
    'goals_list_progress',
    {
      goalId: goalA.goalId,
      progressId: first.output.progress.progressId,
      idempotencyKey: issueKey,
    },
    'run-5',
    'call-2',
  );
  assert.equal(badCombineList.isError, true);
  assert.equal(badCombineList.output.error, 'invalid_input');

  // Reopen SQLite database to confirm zero-migration persistence of idempotencyKey in progress-meta
  await db.close();
  db = await openSqliteStorage({ dataRoot });

  const lookupA = await invoke(
    'goals_list_progress',
    { goalId: goalA.goalId, idempotencyKey: issueKey },
    'run-6',
    'call-1',
  );
  assert.equal(lookupA.isError, false, JSON.stringify(lookupA.output));
  assert.equal(lookupA.output.item.progressId, first.output.progress.progressId);
  assert.equal(lookupA.output.item.idempotencyKey, issueKey);
  assert.equal(lookupA.output.item.kind, 'insight');

  const lookupB = await invoke(
    'goals_list_progress',
    { goalId: goalB.goalId, idempotencyKey: issueKey },
    'run-6',
    'call-2',
    goalB,
  );
  assert.equal(lookupB.isError, false);
  assert.equal(lookupB.output.item.progressId, goalBPublish.output.progress.progressId);
  assert.equal(lookupB.output.item.idempotencyKey, issueKey);

  // Timeline listing also exposes idempotencyKey and has only 1 entry for Goal A
  const timelineA = await invoke(
    'goals_list_progress',
    { goalId: goalA.goalId },
    'run-6',
    'call-3',
  );
  assert.equal(timelineA.isError, false);
  assert.equal(timelineA.output.items.length, 1);
  assert.equal(timelineA.output.items[0].idempotencyKey, issueKey);
});
