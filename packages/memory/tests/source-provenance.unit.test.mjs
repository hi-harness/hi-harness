import assert from 'node:assert/strict';
import test from 'node:test';
import {
  memorySourceFromEvent,
  memoryInputFromHistory,
  prepareMemoryBatches,
} from '../dist/generation.js';
const now = '2026-11-17T10:00:00+08:00';
const environment = { now, timezone: 'Asia/Shanghai', user: '', goals: [] };
const chat = {
  app: 'fixture.im',
  id: 'group-1',
  kind: 'group',
  title: '项目讨论',
  messages: [{ id: 'message-1', threadId: 'topic-1', rootMessageId: 'root-1' }],
};
function event(id, body, extra = {}) {
  return {
    eventId: id,
    received: {
      receive_timestamp: now,
      event: {
        request_id: id,
        timestamp: now,
        client: {
          os: 'service',
          app: 'fixture.im',
          detail: {
            connection_id: 'connection-1',
            source_conversation_id: chat.id,
            source_conversation: chat,
            unneeded_private_detail: 'DO_NOT_COPY',
          },
        },
        body,
        ...extra,
      },
    },
  };
}

test('source metadata, full text and supplied conversation background survive event and manual history ingestion', () => {
  const body = '开头'.repeat(600) + '重要的中间事实' + '结尾'.repeat(300);
  const record = event('e1', body, { context: '小林：我们讨论的是星轨方案，交付人是小周。' });
  const source = memorySourceFromEvent(record, 'Asia/Shanghai');
  assert.ok(source.text.includes(body));
  assert.match(source.text, /重要的中间事实/);
  assert.match(source.text, /前文（背景）：\n小林/);
  assert.doesNotMatch(JSON.stringify(source), /DO_NOT_COPY/);
  assert.deepEqual(source.sourceConversation, { ...chat, connectionId: 'connection-1' });
  assert.equal(source.sourceRef, 'event:e1');
  assert.equal(
    source.conversationId,
    undefined,
    'external chat IDs must not masquerade as hi harness conversation IDs',
  );
  const converted = memoryInputFromHistory(environment, [record], {
    conversations: [],
    messages: [],
    turns: [],
  });
  assert.deepEqual(converted.events[0].sourceConversation, source.sourceConversation);
  assert.equal(converted.events[0].text, source.text);
});

test('missing metadata remains unknown, while inconsistent or malformed chat identity is rejected', () => {
  const record = event('e', '消息');
  delete record.received.event.client.detail.source_conversation;
  assert.deepEqual(memorySourceFromEvent(record).sourceConversation, {
    app: 'fixture.im',
    id: chat.id,
    connectionId: 'connection-1',
  });
  delete record.received.event.client.detail.source_conversation_id;
  assert.equal(memorySourceFromEvent(record).sourceConversation, undefined);
  const mismatch = event('mismatch', '消息');
  mismatch.received.event.client.detail.source_conversation_id = 'different-chat';
  assert.throws(() => memorySourceFromEvent(mismatch), /memory_source_conversation_mismatch/);
  const malformed = event('malformed', '消息');
  malformed.received.event.client.detail.source_conversation = { ...chat, kind: 'invented' };
  assert.throws(() => memorySourceFromEvent(malformed));
});

test('batch budgeting keeps an interleaved source chat together and namespaces identical chat IDs by app and connection', async () => {
  const source = (id, app, connectionId, minute) => ({
    ...memorySourceFromEvent(event(id, '消息'.repeat(12000))),
    sourceTime: `2026-11-17T09:${minute}:00+08:00`,
    sourceConversation: { ...chat, app, connectionId },
  });
  const a1 = source('a1', 'fixture.im', 'connection-a', '02');
  const b1 = source('b1', 'fixture.im', 'connection-b', '01');
  const a2 = source('a2', 'fixture.im', 'connection-a', '01');
  const c1 = source('c1', 'other.im', 'connection-a', '01');
  const contextWindow = 40_000;
  const prepared = await prepareMemoryBatches(
    { environment, sessions: [], events: [a1, b1, a2, c1] },
    { model: 'fixture', contextWindow },
  );
  const ids = prepared.batches.map((batch) => batch.sources.map((s) => s.sourceId));
  assert.ok(ids.some((batch) => batch.includes('event:a1') && batch.includes('event:a2')));
  const first = prepared.batches[0].sources.map((s) => s.sourceId);
  assert.deepEqual(first.slice(0, 2), ['event:a2', 'event:a1']);
  assert.ok(
    first.indexOf('event:b1') < 0,
    'a different connection must not be inserted into the same source group',
  );
  assert.deepEqual(ids.flat().sort(), ['event:a1', 'event:a2', 'event:b1', 'event:c1']);
  assert.ok(
    prepared.batches.every((batch) => batch.inputTokenUpperBound <= contextWindow - 8192 - 1024),
  );
});
