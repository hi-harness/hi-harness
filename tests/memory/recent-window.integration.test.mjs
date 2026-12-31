import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRecentMemoryService } from '../../packages/memory/dist/index.js';
import { openMemorySqlite } from '../support/memory-sqlite.mjs';

const context = {
  scope: { tenantId: 'tenant', accountId: 'account', agentId: 'agent' },
  principalId: 'person',
  requestId: 'request',
  traceId: 'trace',
};
const conversation = { sourceKind: 'hi', connectionId: 'local', conversationId: 'notes' };
const conversations = [conversation];
const sentAt = '2026-01-15T12:00:00.000Z';
const first = { op: 'upsert', messageId: 'one', text: 'quartz', sourceRevision: 1, sentAt };
const second = { ...first, messageId: 'two', text: 'celadon' };

async function fixture(t) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-recent-window-'));
  let db = await openMemorySqlite({ dataRoot });
  t.after(async () => {
    await db.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const service = () =>
    createRecentMemoryService(db.recentMemory, db.recentJsonl, () => Date.parse(sentAt));
  const recent = service();
  await recent.ingest(context, { conversation, messages: [first] });
  const [initial] = (await recent.list(context, {})).items;
  return {
    initialWindow: initial.item.windowId,
    ingest: (...messages) => recent.ingest(context, { conversation, messages }),
    async reopen() {
      await db.close();
      db = await openMemorySqlite({ dataRoot });
      return service();
    },
  };
}

for (const change of ['retract', 'move']) {
  test(`a batch can ${change} the last message and start a new window on the same thread`, async (t) => {
    const f = await fixture(t);
    const edit =
      change === 'retract'
        ? { op: 'retract', messageId: first.messageId, sentAt, sourceRevision: 2 }
        : { ...first, threadId: 'other', sourceRevision: 2 };
    await f.ingest(edit, second);
    const recent = await f.reopen();
    const recall = async (query) => (await recent.recall(context, { conversations, query })).items;
    const [arrival] = await recall(second.text);
    assert.equal(arrival.messageId, second.messageId);
    assert.ok(arrival.windowId);
    assert.notEqual(arrival.windowId, f.initialWindow);
    const original = await recall(first.text);
    if (change === 'retract') assert.deepEqual(original, []);
    else {
      assert.equal(original[0].threadId, 'other');
      assert.notEqual(original[0].windowId, arrival.windowId);
    }
  });
}

test('an edit that seals a window keeps later arrivals in the batch out of its claim', async (t) => {
  const f = await fixture(t);
  await f.ingest({ ...first, text: 'x'.repeat(3000), sourceRevision: 2 }, second);
  const recent = await f.reopen();
  const claim = await recent.claimWindow(context, { conversations });
  assert.equal(claim.windowId, f.initialWindow);
  assert.deepEqual(
    claim.messages.map((message) => message.messageId),
    [first.messageId],
  );
  const page = await recent.list(context, { limit: 1 });
  assert.equal(page.items[0].item.messageId, second.messageId);
  assert.notEqual(page.items[0].item.windowId, claim.windowId);
  const older = await recent.list(context, { limit: 1, cursor: page.nextCursor });
  assert.equal(older.items[0].item.sourceRevision, 2);
  assert.equal(older.items[0].item.windowId, claim.windowId);
});
