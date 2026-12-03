import assert from 'node:assert/strict';
import test from 'node:test';
import { notifyGoalEdit } from '../dist/index.js';

test('a saved goal edit exposes unconfirmed destinations while keeping older clients readable', async () => {
  const targetIds = [];
  const conversations = {
    async goal() {
      return { conversationId: 'goal-chat' };
    },
    async deliver(_context, delivery) {
      targetIds.push(delivery.conversationId);
      if (delivery.conversationId === 'goal-chat') throw new Error('simulated unavailable');
    },
  };
  const before = { homeConversationId: 'main-chat', goalId: 'g1', title: 'UTF-8 项目', rules: [] };
  const after = { ...before, title: 'UTF-8 项目 / R&D' };
  const result = await notifyGoalEdit(
    conversations,
    { requestId: 'goal-edit-locale-fixture' },
    before,
    'goals_edit',
    { patch: { title: after.title } },
    after,
  );
  assert.deepEqual(targetIds.sort(), ['goal-chat', 'main-chat']);
  assert.deepEqual(result.notificationUnconfirmed, ['goal']);
  assert.equal(result.notificationWarnings.length, 1);
  assert.match(result.notificationWarnings[0], /Goal session/);
});
