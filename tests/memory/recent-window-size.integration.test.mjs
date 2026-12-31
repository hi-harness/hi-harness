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
const sentAt = '2026-01-15T12:00:00.000Z';
const message = (messageId, text) => ({ op: 'upsert', messageId, sentAt, sourceRevision: 1, text });

for (const [label, text] of [
  ['BMP ideographs', '\u5b57'.repeat(2998)],
  ['supplementary ideographs', '\u{20bb7}'.repeat(1499)],
  ['emoji', '\u{1f680}'.repeat(1499)],
]) {
  test(`recent windows seal at 3000 UTF-16 units across SQLite reopens with ${label}`, async (t) => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'hh-window-size-'));
    let now = Date.parse(sentAt);
    let db = await openMemorySqlite({ dataRoot });
    t.after(async () => {
      await db.close();
      await rm(dataRoot, { recursive: true, force: true });
    });
    const open = () => createRecentMemoryService(db.recentMemory, db.recentJsonl, () => now);
    let recent = open();
    const batch = { sourceKind: 'hi', connectionId: 'local', conversationId: 'batch' };
    const split = { ...batch, conversationId: 'split' };
    const first = message('first', text);
    const below = message('below', 'a');
    const boundary = message('boundary', 'b');
    const tail = message('tail', 'c');
    const claim = (conversation) => recent.claimWindow(context, { conversations: [conversation] });
    await recent.ingest(context, { conversation: batch, messages: [first, below, boundary, tail] });
    await recent.ingest(context, { conversation: split, messages: [first] });
    await db.close();
    db = await openMemorySqlite({ dataRoot });
    recent = open();
    await recent.ingest(context, { conversation: split, messages: [below] });
    assert.equal(await claim(split), null);
    await recent.ingest(context, { conversation: split, messages: [boundary, tail] });

    for (const conversation of [batch, split]) {
      const window = await claim(conversation);
      assert.deepEqual(
        window?.messages.map((m) => m.messageId),
        ['first', 'below', 'boundary'],
      );
      const { windowId, revision, claimToken } = window;
      await recent.finishWindow(context, { windowId, revision, claimToken, outcome: 'processed' });
    }

    now += 299_999;
    assert.equal(await claim(split), null);
    now++;
    assert.deepEqual(
      (await claim(split))?.messages.map((m) => m.messageId),
      ['tail'],
    );
  });
}
