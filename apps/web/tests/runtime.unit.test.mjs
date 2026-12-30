import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatInlineImagePath } from '@hi-harness/client-sdk';
import { runtime, runDetails, extractMedia } from '../dist/runtime.js';

test('inline images use the scoped binary transport and reject failed reads', async () => {
  const path = chatInlineImagePath('chat', 'reply', 0);
  const { signal } = new AbortController();
  const requests = [];
  const api = runtime(
    {
      forAgent: (agent) => ({
        request: () => assert.fail('Expected binary transport'),
        async raw(input, options) {
          requests.push({ agent, input, signal: options.signal });
          return {
            status: requests.length === 1 ? 200 : 404,
            headers: { 'content-type': 'image/png' },
            bodyBase64: 'iVBORw==',
          };
        },
      }),
    },
    'blue',
  );
  const image = await api.attachments.read(path, signal);
  assert.equal(image.type, 'image/png');
  assert.deepEqual([...new Uint8Array(await image.arrayBuffer())], [137, 80, 78, 71]);
  await assert.rejects(api.attachments.read('/Users/example/chart.png', signal));
  assert.deepEqual(requests, [
    { agent: 'blue', input: { method: 'GET', path, responseType: 'base64' }, signal },
  ]);
  await assert.rejects(api.attachments.read(path, signal));
});

test('reference gateway selects scoped chat actions, agent and approval decisions', async () => {
  const calls = [];
  const api = runtime(
    {
      forAgent(agent) {
        return {
          async request(path, method, body) {
            calls.push([path, body, agent, method]);
            if (path === '/v1/conversations')
              return {
                items: [
                  { conversationId: 's', purpose: 'history' },
                  { conversationId: 'a', purpose: 'main' },
                ],
              };
          },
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
    calls.slice(1).map((c) => c.slice(0, 2)),
    [
      [path + '?limit=40&paged=1', undefined],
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
