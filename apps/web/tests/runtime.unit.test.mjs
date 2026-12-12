import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runtime, runDetails } from '../src/runtime.ts';

test('reference gateway selects scoped chat actions, agent and approval decisions', async () => {
  const calls = [];
  const api = runtime(
    {
      async request(path, body, agent) {
        calls.push([path, body, agent]);
        if (path === '/v1/chat/conversations')
          throw Object.assign(new Error('gateway_http_404'), { status: 404 });
        if (path === '/v1/conversations')
          return {
            items: [
              { conversationId: 's', purpose: 'history' },
              { conversationId: 'a', purpose: 'main' },
            ],
          };
      },
    },
    'blue',
  );
  assert.equal((await api.conversations())[0].conversationId, 'a');
  await api.snapshot('a');
  await api.send('a', 'hello', '123');
  await api.interrupt('a');
  await api.permission('a', 'codex', 'ask');
  for (const decision of ['once', 'always', 'deny']) await api.approve('a', 'approval', decision);
  assert.ok(calls.every((c) => c[2] === 'blue'));
  const path = '/v1/chat/conversations/a';
  assert.deepEqual(
    calls.slice(2).map((c) => c.slice(0, 2)),
    [
      [path, undefined],
      [path + '/messages', { text: 'hello', clientMessageId: '123' }],
      [path + '/interrupt', {}],
      [path + '/runtime', { profileId: 'codex', permission: 'ask' }],
      ...['allow', 'allow-always', 'deny'].map((decision) => [
        path + '/approvals',
        { approvalId: 'approval', decision },
      ]),
    ],
  );
});
test('compact gateway uses flat messages endpoint with idempotency key', async () => {
  const api = runtime(
    {
      async request(path, body) {
        if (path.endsWith('conversations')) return [];
        return { path, body };
      },
    },
    'blue',
  );
  await api.conversations();
  assert.deepEqual(await api.send('a', 'hello', '123'), {
    path: '/v1/chat/messages',
    body: { conversationId: 'a', text: 'hello', clientMessageId: '123' },
  });
});
test('only current unresolved approvals and final tool state are projected', () => {
  const events = ['approval_required', 'approval_resolved', 'tool_started', 'tool_completed'].map(
    (type) => ({
      runId: 'r',
      event: { type, approvalRef: 'x', callId: 'tool', name: 'test', request: { id: 'x' } },
    }),
  );
  const chat = { runId: 'r', status: 'awaiting_approval', events };
  assert.deepEqual(runDetails(chat).approvals, []);
  assert.deepEqual(
    runDetails(chat).steps.map((s) => s.status),
    ['done'],
  );
  assert.deepEqual(runDetails({ ...chat, events: events.slice(0, 1) }).approvals, [{ id: 'x' }]);
  assert.deepEqual(
    runDetails({ ...chat, runId: 'other', events: events.slice(0, 1) }).approvals,
    [],
  );
});
