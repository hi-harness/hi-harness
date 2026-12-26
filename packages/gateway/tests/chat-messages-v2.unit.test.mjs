import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationError } from '@hi-harness/contracts';
import { isDirectAccessRouteAllowed, startGateway } from '../dist/index.js';

const v1 = '/v1/chat/conversations/chat%201/messages';
const v2 = '/v1/chat/v2/conversations/chat%201/messages';
const whole = { mode: 'message', messageId: 'a' };
const selection = { mode: 'selection', messageId: 'a', text: 'Line', comment: 'Why?' };
const body = { text: '', clientMessageId: 'm', quotes: [selection, whole, selection] };

async function fixture(t) {
  const calls = [];
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      authenticate: async () => ({
        principalId: 'alice',
        scope: { tenantId: 't', accountId: 'alice', agentId: 'default' },
      }),
      conversations: {
        async get() {
          return {};
        },
        async append(_context, message, projection) {
          calls.push({ message, projection });
          if (message.conversationId === 'missing')
            throw new ApplicationError('not_found', 'Conversation not found');
          return projection === 'receipt' ? { messageId: 'saved' } : { messages: [] };
        },
      },
      chatAttachments: {
        async prepareForConversation() {
          throw new ApplicationError('not_found', 'Attachment not found');
        },
      },
    },
  );
  t.after(() => gateway.close());
  async function post(path, data) {
    const res = await fetch(gateway.url + path, {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    return [res.status, await res.json()];
  }
  return { calls, post };
}

test('V2 passes ordered quotes and an empty visible body to append, preserving V1', async (t) => {
  const { calls, post } = await fixture(t);
  assert.equal(isDirectAccessRouteAllowed('POST', v2), true);
  assert.equal(isDirectAccessRouteAllowed('GET', v2), false);
  assert.equal(isDirectAccessRouteAllowed('POST', v2.replace('messages', 'steer')), false);
  assert.deepEqual(await post(v2, body), [200, { messages: [] }]);
  const hidden = { ...body, text: 'context', displayText: '' };
  assert.deepEqual(await post(v2 + '?response=receipt', hidden), [200, { messageId: 'saved' }]);
  const legacy = { text: 'Explain', clientMessageId: 'old', quote: whole };
  assert.deepEqual(await post(v1, legacy), [200, { messages: [] }]);
  assert.deepEqual(calls, [
    { message: { ...body, conversationId: 'chat 1' }, projection: undefined },
    { message: { ...hidden, conversationId: 'chat 1' }, projection: 'receipt' },
    { message: { ...legacy, conversationId: 'chat 1' }, projection: undefined },
  ]);
});

test('V2 rejects invalid quotes before append and reserves not_found for missing routes', async (t) => {
  const { calls, post } = await fixture(t);
  for (const quotes of [
    undefined,
    [],
    whole,
    [{ ...whole, role: 'user' }],
    [whole, { ...selection, comment: 1 }],
  ]) {
    assert.equal((await post(v2, { ...body, quotes }))[0], 400);
  }
  assert.equal((await post(v2, { ...body, quote: whole }))[0], 400);
  assert.equal((await post(v1, { ...body, quotes: undefined, quote: whole }))[0], 400);
  assert.deepEqual(await post(v2.replace('messages', 'steer'), body), [
    404,
    { error: 'not_found' },
  ]);
  assert.equal(calls.length, 0);
  for (const [path, data, error] of [
    [v1, { text: 'Hello', clientMessageId: 'old' }, 'not_found'],
    [v2, body, 'resource_not_found'],
  ]) {
    assert.deepEqual(await post(path.replace('chat%201', 'missing'), data), [404, { error }]);
    assert.deepEqual(await post(path, { ...data, attachmentIds: ['missing'] }), [404, { error }]);
  }
});
