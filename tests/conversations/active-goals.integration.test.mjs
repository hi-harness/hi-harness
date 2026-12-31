import assert from 'node:assert/strict';
import test from 'node:test';
import { testDirectory } from '../support/test-directory.mjs';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { compileConversationContext } from '../../packages/context/dist/index.js';
import { withGoalContext } from '../../apps/runtime-service/dist/bootstrap/goals/goal-context.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';

const context = {
  scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
  principalId: 'owner',
  requestId: 'active-goals',
  traceId: 'active-goals',
};

test('Main prioritizes source, ID and title over recent edits and can recover omitted Goals via goals_list', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await testDirectory('hh-goal-overview-') });
  t.after(() => storage.close());
  const create = (
    title,
    description = 'Weekly plan',
    ownerPrincipalId = context.principalId,
    scope = context.scope,
  ) =>
    storage.goals.create(scope, {
      ownerPrincipalId,
      homeConversationId: 'main',
      title,
      description,
      kind: 'outcome',
      rules: [],
      doneWhen: ['Ready'],
    });
  const source = await create('Review');
  const byId = await create('Project Blue');
  const byTitle = await create('发布准备');
  const first = await create('Opaque', 'x'.repeat(400) + 'Release_100%');
  const second = await create('RELEASE_100% archive');
  const other = await create('ReleaseX1001');
  const paused = await create('Release_100% paused');
  await storage.goals.update(context.scope, {
    goalId: paused.goalId,
    expectedRevision: paused.revision,
    patch: { state: 'paused' },
  });
  for (let i = 0; i < 25; i++) await create('Later ' + i);
  await create('Release_100% private', 'private', 'other');
  await create('Release_100% account', 'account', context.principalId, {
    ...context.scope,
    accountId: 'second',
  });
  const trigger = {
    messageId: 'm1',
    conversationId: 'main',
    seq: 1,
    role: 'user',
    origin: 'session',
    sourceRef: 'goal:' + source.goalId + ':source-conversation',
    text: 'Compare 发布准备 to ' + byId.goalId + ' and Release_100% private',
    createdAt: '2026-11-01T00:00:00Z',
  };
  const compiler = withGoalContext(storage, { compile: compileConversationContext });
  const { instruction } = await compiler.compile(context, {
    conversation: {
      ...context.scope,
      conversationId: 'main',
      title: 'Main',
      purpose: 'main',
      createdAt: trigger.createdAt,
    },
    trigger,
    messages: [trigger],
  });
  const section = instruction
    .split('Active Goals when this session started:\n')[1]
    .split('\n\nUse goals_get')[0];
  const ids = [...section.matchAll(/^- ([^:]+):/gm)].map((match) => match[1]);
  assert.equal(ids.length, 16);
  assert.deepEqual(ids.slice(0, 3), [source.goalId, byId.goalId, byTitle.goalId]);
  assert.ok(!ids.includes(first.goalId));
  assert.doesNotMatch(section, /private|account|paused/);
  assert.match(section, /Additional active Goals omitted/);

  const service = createGoalToolService(storage, { names: ['goals_list'] });
  let seq = 0;
  const list = async (input) =>
    (
      await service.invoke(context, {
        name: 'goals_list',
        callId: 'lookup-' + ++seq,
        runId: 'run',
        origin: { conversationId: 'main', runId: 'run' },
        input,
      })
    ).output;
  const search = { searchText: '  release_100% ', limit: 1 };
  const one = await list(search);
  assert.equal(one.items.length, 1);
  assert.ok(one.nextCursor);
  const two = await list({ ...search, cursor: one.nextCursor });
  assert.equal(two.nextCursor, undefined);
  assert.deepEqual(
    [one.items[0].goalId, two.items[0].goalId],
    [first.goalId, second.goalId].sort(),
  );
  assert.deepEqual(
    (await list({ searchText: '发布' })).items.map((g) => g.goalId),
    [byTitle.goalId],
  );
  assert.deepEqual(
    (await list({ searchText: other.goalId })).items.map((g) => g.goalId),
    [other.goalId],
  );
  assert.deepEqual(
    (await list({ searchText: search.searchText, filter: { states: ['paused'] } })).items.map(
      (g) => g.goalId,
    ),
    [paused.goalId],
  );
  assert.equal((await list({ searchText: ' ' })).error, 'invalid_input');
  assert.equal((await list({ searchText: 'x'.repeat(201) })).error, 'invalid_input');
});
