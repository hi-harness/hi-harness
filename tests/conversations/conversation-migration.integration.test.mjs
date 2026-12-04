import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';

const alice = {
  scope: { tenantId: 't1', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};

async function open(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'hh-migrate-'));
  const storage = await openSqliteStorage(path.join(directory, 'state.sqlite'));
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return storage;
}

function service(storage, options = {}) {
  return createConversationService({
    storage,
    runtimeProfileId: 'debug',
    authorizeDispatch: async () => {},
    ...options,
  });
}

test('chat uses row storage and its own cursor across restarts with an existing account', async (t) => {
  const storage = await open(t);
  const records = [
    ['conversation-control', 'keep-old-storage', true],
    ['conversation-sync-cursor', 'main', 'old-stream:12'],
    [
      'conversation_state_v1',
      'main',
      { version: 4, conversations: [{ conversationId: 'old-main' }] },
    ],
    [
      'conversations',
      'old-main',
      { principalId: alice.principalId, snapshot: { conversationId: 'old-main' } },
    ],
    [
      'conversation-reply-fallbacks',
      'old-run',
      {
        context: alice,
        text: 'old reply',
        origin: { conversationId: 'old-main', runId: 'old-run' },
      },
    ],
    [
      'conversation-run-details',
      'old-run',
      {
        run: {
          runId: 'old-run',
          conversationId: 'old-main',
          sessionId: 'old-session',
          messages: [],
        },
      },
    ],
    ['conversation-runs', 'old-run', { principalId: alice.principalId, run: { runId: 'old-run' } }],
  ];
  await storage.transaction(alice, async (tx) => {
    for (const [collection, id, value] of records)
      await tx.put(collection, { id, value, expectedRevision: null });
  });
  const first = service(storage);
  const cursor = await first.syncCursor(alice);
  assert.notEqual(cursor, 'old-stream:12');
  const main = await first.main(alice);
  assert.notEqual(main.conversationId, 'old-main');
  const delivered = await first.deliver(alice, {
    conversationId: main.conversationId,
    text: 'current message',
    clientMessageId: 'new-input',
    wake: 'next',
  });
  await first.close();
  await storage.transaction(alice, (tx) =>
    tx.put('conversation-reply-fallbacks', {
      id: 'current-run',
      expectedRevision: null,
      value: {
        context: alice,
        text: 'current reply',
        origin: { conversationId: main.conversationId, runId: 'current-run' },
      },
    }),
  );
  const replies = [];
  const restarted = service(storage, {
    deliverReplyFallback: (_context, text) => replies.push(text),
  });
  await restarted.resume(alice);
  assert.deepEqual(replies, ['current reply']);
  t.after(() => restarted.close());
  const snapshot = await restarted.snapshot(alice);
  assert.deepEqual(
    snapshot.conversations.map((c) => c.conversationId),
    [main.conversationId],
  );
  assert.deepEqual(
    snapshot.messages.map((m) => m.messageId),
    [delivered.message.messageId],
  );
  assert.equal((await restarted.changes(alice, cursor)).changes.length, 2);
  const history = await storage.readHistory(alice, {
    conversationId: main.conversationId,
    limit: 5,
  });
  assert.equal(history.items.length, 1);
  await assert.rejects(storage.readHistory(alice, { conversationId: 'old-main', limit: 5 }), {
    code: 'not_found',
  });
  await assert.rejects(storage.readHistory(alice, { runId: 'old-run', limit: 5 }), {
    code: 'not_found',
  });
  await storage.transaction(alice, async (tx) => {
    for (const [collection, id, value] of records)
      assert.deepEqual(await tx.get(collection, id), { id, revision: 1, value });
  });
});
