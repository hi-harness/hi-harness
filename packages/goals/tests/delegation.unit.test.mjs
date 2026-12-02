import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceGoal } from '../dist/index.js';

const context = {
  scope: { tenantId: 'team', accountId: 'account', agentId: 'pa' },
  principalId: 'alice',
};
const goal = { goalId: 'release', title: 'Release', ownerPrincipalId: 'alice', state: 'active' };
const input = {
  goalId: 'release',
  instruction: 'Review launch',
  wake: 'now',
  operationId: 'advance-1',
  origin: { conversationId: 'main', runId: 'r' },
};

function ports({ source = 'main', target = goal } = {}) {
  const deliveries = [];
  const storage = {
    goals: {
      get: async (scope, id) => {
        assert.deepEqual(scope, context.scope);
        assert.equal(id, input.goalId);
        return target;
      },
    },
  };
  const conversations = {
    get: async () => ({ purpose: source }),
    goal: async () => ({ conversationId: 'goal-chat' }),
    deliver: async (_ctx, delivery) => {
      deliveries.push(delivery);
      return {
        status: 'queued',
        message: { messageId: 'm' },
        turn: { turnId: 'turn', state: 'queued' },
        duplicate: true,
      };
    },
  };
  return { storage, conversations, deliveries };
}

test('main delegates using the original operation key and session provenance', async () => {
  const deps = ports();
  const result = await advanceGoal(deps, context, input);
  assert.deepEqual(result, {
    goalId: 'release',
    conversationId: 'goal-chat',
    messageId: 'm',
    turnId: 'turn',
    status: 'queued',
    duplicate: true,
  });
  assert.equal(deps.deliveries.length, 1);
  const [sent] = deps.deliveries;
  assert.equal(sent.clientMessageId, input.operationId);
  assert.deepEqual(sent.trigger, {
    kind: 'session',
    conversationId: 'main',
    runId: 'r',
    summary: input.instruction,
  });
  assert.equal(sent.wake, 'now');
});
test('a Goal cannot delegate to a sibling from its own conversation', async () => {
  const deps = ports({ source: 'goal' });
  await assert.rejects(advanceGoal(deps, context, input), { code: 'forbidden' });
  assert.deepEqual(deps.deliveries, []);
});
test('foreign and missing goals reveal the same result to the caller', async () => {
  for (const target of [null, { ...goal, ownerPrincipalId: 'bob' }]) {
    const deps = ports({ target });
    await assert.rejects(advanceGoal(deps, context, input), { code: 'not_found' });
    assert.deepEqual(deps.deliveries, []);
  }
});
test('a paused Goal receives no delegated turn', async () => {
  const deps = ports({ target: { ...goal, state: 'paused' } });
  await assert.rejects(advanceGoal(deps, context, input), { code: 'conflict' });
  assert.deepEqual(deps.deliveries, []);
});
