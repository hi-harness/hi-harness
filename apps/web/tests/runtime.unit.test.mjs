import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatInlineImagePath } from '@hi-harness/client-sdk';
import { runtime, runDetails, extractMedia, approvalRequest } from '../dist/runtime.js';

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

test('work, progress and task confirmations stay on the selected agent', async () => {
  const pending = {
    taskId: 'task/a',
    state: 'awaiting_confirmation',
    revision: 8,
    confirmation: { confirmationId: '10000000-0000-4000-8000-000000000000' },
  };
  const task = { taskId: 'other', state: 'done', conversationId: 'thread' };
  const goal = { goalId: 'goal', description: 'Next steps' };
  const update = { updateId: 'update', conversationId: 'goal-chat', content: 'Ready' };
  const answers = new Map([
    ['/v1/goals?limit=100', [goal]],
    ['/v1/tasks?limit=100', [pending, task]],
    ['/v1/tasks?limit=100&state=awaiting_confirmation', [pending]],
    ['/v1/goal-updates', [update]],
  ]);
  const replies = [];
  const api = runtime(
    {
      forAgent(agent) {
        assert.equal(agent, 'blue');
        return {
          async request(path, method, body) {
            if (method === 'POST') {
              replies.push([path, body]);
              if (body.expectedRevision !== pending.revision) throw new Error('revision_conflict');
              return {};
            }
            assert.ok(answers.has(path), path);
            return { items: answers.get(path) };
          },
        };
      },
    },
    'blue',
  );
  assert.deepEqual(await api.work(), [[goal], [task], [pending]]);
  assert.deepEqual(await api.progress(), [update]);
  assert.deepEqual(replies, []);
  const reply = {
    confirmationId: pending.confirmation.confirmationId,
    expectedRevision: pending.revision,
    decision: 'revise',
    feedback: 'Keep the heading',
  };
  await api.confirmTask(pending.taskId, reply);
  assert.deepEqual(replies, [['/v1/tasks/task%2Fa/confirm', reply]]);
  await assert.rejects(
    api.confirmTask(pending.taskId, { ...reply, expectedRevision: 7 }),
    /revision_conflict/,
  );
  assert.equal(replies.length, 2);
});

test('command previews never elide additional approval details', () => {
  const command = { command: 'pnpm test', cwd: '/workspace' };
  assert.deepEqual(approvalRequest({ kind: 'command', details: command }), {
    type: 'shell_command',
    ...command,
  });
  for (const details of [{ ...command, reason: 'Check this change' }, ['pnpm', 'test'], null]) {
    const request = approvalRequest({ kind: 'command', details });
    assert.equal(request.type, 'tool_call');
    assert.deepEqual(JSON.parse(request.parameters), details);
  }
});
