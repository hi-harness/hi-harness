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
test('artifact media uses the scoped JSON preview, never the attachment binary path', async () => {
  const calls = [];
  const path = '/v1/conversations/c/artifacts/a/preview';
  const image = { kind: 'image', mimeType: 'image/png', base64: 'iVBORw==' };
  const api = runtime(
    {
      forAgent: () => ({
        async raw() {
          assert.fail('Artifact previews are JSON');
        },
        async request(url, method, body) {
          calls.push({ url, method, body });
          return image;
        },
      }),
    },
    'agent',
  );
  const text = '![Diagram](' + path + ')';
  const media = extractMedia({ text, conversationId: 'c' });
  assert.equal(media.items[0].artifactId, 'a');
  assert.equal(extractMedia({ text, conversationId: 'other' }).items.length, 0);
  await assert.rejects(api.attachments.read(path), /invalid_attachment/);
  assert.deepEqual(await api.readChatFile('c', { id: media.items[0].artifactId }), image);
  assert.deepEqual(calls, [{ url: path, method: 'GET', body: undefined }]);
});
