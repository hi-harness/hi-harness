import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunUsageProjector } from '../dist/run-usage.js';

test('a usage retry runs after the active drain when its delay has already elapsed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const context = {
    scope: { tenantId: 'team', accountId: 'account', agentId: 'pa' },
    principalId: 'account',
    requestId: 'usage-retry',
    traceId: 'usage-retry',
  };
  const conversation = { conversationId: 'conversation', title: 'Conversation' };
  const pending = new Map(
    ['earlier', 'later'].map((id) => [
      id,
      { id, revision: 1, value: { runId: id, principalId: 'account', sequence: 1, conversation } },
    ]),
  );
  const chats = {
    async read(_context, query) {
      return query({
        pendingRunUsage: async () => ({ items: [...pending.values()] }),
        get: async (collection, id) =>
          collection === 'conversation-usage-outbox'
            ? pending.get(id)
            : { value: { principalId: 'account' } },
        runDetail: async (runId) => ({
          value: {
            run: { runId, conversationId: 'conversation', startedAt: '2026-01-01T00:00:00.000Z' },
            session: {},
          },
        }),
      });
    },
    async write(_context, query) {
      return query({ acknowledgeRunUsage: async (id) => pending.delete(id) });
    },
  };
  const laterStarted = Promise.withResolvers();
  const finishLater = Promise.withResolvers();
  const attempts = [];
  const errors = [];
  const projector = createRunUsageProjector(
    chats,
    async (_context, { id }) => {
      attempts.push(id);
      if (attempts.length === 1) throw Error('Temporary usage storage failure');
      if (id === 'run:later') {
        laterStarted.resolve();
        await finishLater.promise;
      }
    },
    (_context, error) => errors.push(error),
  );
  t.after(async () => {
    finishLater.resolve();
    await projector.close();
  });

  const scan = projector.resume(context);
  await laterStarted.promise;
  t.mock.timers.tick(5_100);
  assert.deepEqual(attempts, ['run:earlier', 'run:later']);

  finishLater.resolve();
  await scan;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(attempts, ['run:earlier', 'run:later', 'run:earlier']);
  assert.equal(errors.length, 1);
  assert.equal(pending.size, 0);
});
