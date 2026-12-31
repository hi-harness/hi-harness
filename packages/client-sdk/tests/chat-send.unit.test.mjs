import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatClient, GatewayClientError } from '../dist/index.js';

const a = { mode: 'message', messageId: 'a' };
const b = { mode: 'selection', messageId: 'a', text: 'Second line' };
const v1 = '/v1/chat/conversations/chat%201/messages';
const v2 = '/v1/chat/v2/conversations/chat%201/messages';

test('send uses one POST and keeps the legacy wire format when it can represent the input', async () => {
  for (const [text, quotes, path, fields] of [
    ['Hello', undefined, v1, {}],
    ['Hello', [], v1, {}],
    ['Explain', [a], v1, { quote: a }],
    ['Explain', [{ ...b, comment: '  ' }], v1, { quote: b }],
    ['', [a], v1, { quote: a, attachmentIds: ['photo'] }],
    ['', [a], v1, { quote: a }],
    ['Explain', [{ ...b, comment: 'Why?' }], v2, { quotes: [{ ...b, comment: 'Why?' }] }],
    ['Compare', [b, a, b], v2, { quotes: [b, a, b] }],
  ]) {
    const calls = [];
    const snapshot = { messages: [] };
    const client = createChatClient({
      async request(path, method, body) {
        calls.push({ path, method, body });
        return snapshot;
      },
    });
    const result = await client.send(
      'chat 1',
      text,
      'm',
      undefined,
      undefined,
      quotes,
      undefined,
      fields.attachmentIds,
    );
    assert.equal(result, snapshot);
    assert.deepEqual(calls, [
      { path, method: 'POST', body: { text, clientMessageId: 'm', ...fields } },
    ]);
  }
});

test('a V2 receipt retry preserves the submitted quotes, hidden context and attachments', async () => {
  const calls = [];
  const receipt = { messageId: 'accepted' };
  const client = createChatClient({
    async request(path, method, body) {
      calls.push({ path, method, body });
      if (calls.length === 1) throw new Error('timeout');
      return receipt;
    },
  });
  const refs = [{ id: 'ref' }];
  const event = { eventId: 'event' };
  const files = ['file'];
  const options = { response: 'receipt', displayText: '' };
  const submit = () => client.send('chat 1', 'context', 'm', options, refs, [a, b], event, files);
  await assert.rejects(submit(), /timeout/);
  assert.equal(calls.length, 1);
  assert.equal(await submit(), receipt);
  const expected = {
    path: v2 + '?response=receipt',
    method: 'POST',
    body: {
      text: 'context',
      clientMessageId: 'm',
      displayText: '',
      references: refs,
      quotes: [a, b],
      eventReference: event,
      attachmentIds: files,
    },
  };
  assert.deepEqual(calls, [expected, expected]);
});

test('only V2 not_found indicates possible incompatibility and never resends through V1', async () => {
  for (const [error, quotes, unsupported] of [
    [new GatewayClientError(404, 'not_found', 'Request failed', 'r'), [a, b], true],
    [new Error('not_found'), [a, b], true],
    [new Error('not_found'), [a], false],
    [new GatewayClientError(404, 'resource_not_found', 'Missing chat', 'r'), [a, b], false],
    [new Error('resource_not_found'), [a, b], false],
    [new Error('gateway_http_404'), [a, b], false],
    [new Error('forbidden'), [a, b], false],
  ]) {
    const paths = [];
    const client = createChatClient({
      async request(path) {
        paths.push(path);
        throw error;
      },
    });
    await assert.rejects(
      client.send('chat 1', 'Explain', 'm', undefined, undefined, quotes),
      (e) =>
        unsupported
          ? e instanceof Error && e.message === 'runtime_upgrade_required' && e.cause === error
          : e === error,
    );
    assert.deepEqual(paths, [quotes.length === 1 ? v1 : v2]);
  }
});

test('an unmigrated caller cannot silently send a message without its quote', async () => {
  let calls = 0;
  const client = createChatClient({
    async request() {
      calls++;
    },
  });
  await assert.rejects(client.send('chat 1', 'Explain', 'm', undefined, undefined, a), TypeError);
  assert.equal(calls, 0);
});
