import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { stopFile, writeFile } from '../../plugins/storage/sqlite/dist/v2/file-execution.js';
import { openSqliteV2Layout } from '../../plugins/storage/sqlite/dist/v2/layout.js';
import { createSqliteV2Storage } from '../../plugins/storage/sqlite/dist/v2/storage.js';
import { testDirectory } from '../support/test-directory.mjs';

const alice = { tenantId: 'tenant', accountId: 'alice', agentId: 'default' };
const bob = { tenantId: 'tenant', accountId: 'bob', agentId: 'default' };
const context = (scope) => ({
  scope,
  principalId: scope.accountId,
  requestId: 'request',
  traceId: 'trace',
});

async function fixture(t) {
  const root = await testDirectory('sqlite-v2-execution-');
  const layout = await openSqliteV2Layout(join(root, 'layout'), 'create');
  const { storage } = createSqliteV2Storage(layout);
  t.after(() => storage.close());
  return {
    storage,
    first: await layout.ensureAgent(alice),
    second: await layout.ensureAgent(bob),
  };
}

function addRecord(file, scope, collection, id, value) {
  file.database
    .prepare(
      `INSERT INTO ${file.recordTable} (tenant,account,agent,collection,id,revision,value)
       VALUES (?,?,?,?,?,1,?)`,
    )
    .run(scope.tenantId, scope.accountId, scope.agentId, collection, id, JSON.stringify(value));
}

test('a busy SQLite v2 writer yields to writes on other files and preserves its own order', async (t) => {
  const { storage, first } = await fixture(t);
  const held = new DatabaseSync(first.files.events.path);
  const completed = [];
  async function write(scope, collection, id, domain) {
    await storage.transaction(context(scope), (tx) =>
      tx.put(collection, { id, expectedRevision: null, value: { id } }, domain),
    );
    completed.push(id);
  }
  held.exec('BEGIN IMMEDIATE');
  const blocked = [
    write(alice, 'events', 'first', 'events'),
    write(alice, 'events', 'second', 'events'),
  ];
  try {
    await Promise.all([
      write(alice, 'conversation-messages', 'chat', 'conversations'),
      write(bob, 'events', 'other', 'events'),
    ]);
    assert.deepEqual(new Set(completed), new Set(['chat', 'other']));
  } finally {
    held.exec('ROLLBACK');
    held.close();
    await Promise.all(blocked);
  }
  assert.deepEqual(completed.slice(2), ['first', 'second']);
  await stopFile(first.files.events);
  await assert.rejects(write(alice, 'events', 'closed', 'events'), /storage_closed/);
});

test('SQLite v2 history is bounded and reads the PA WAL snapshot on a separate connection', async (t) => {
  const { storage, first, second } = await fixture(t);
  const conversationId = 'shared-test-id';
  const query = { conversationId, limit: 10 };
  function message(file, scope, seq, text) {
    addRecord(file, scope, 'conversation-messages', JSON.stringify([conversationId, seq]), {
      conversationId,
      seq,
      text,
      role: 'user',
      createdAt: '2026-12-04T00:00:00.000Z',
    });
  }
  const aliceFile = first.files.conversations;
  const bobFile = second.files.conversations;
  addRecord(aliceFile, alice, 'conversation-views', conversationId, {});
  addRecord(bobFile, bob, 'conversation-views', conversationId, {});
  message(aliceFile, alice, 1, 'committed');
  message(bobFile, bob, 1, 'other account');
  const reader = storage.readHistory;
  const pending = Promise.withResolvers();
  const staged = Promise.withResolvers();
  const writer = writeFile(aliceFile, async () => {
    try {
      message(aliceFile, alice, 2, 'uncommitted');
      staged.resolve();
      await pending.promise;
    } catch (error) {
      staged.reject(error);
      throw error;
    }
  });
  try {
    await staged.promise;
    const firstRead = reader(context(alice), query);
    const secondRead = reader(context(bob), query);
    assert.equal((await reader(context(alice), query)).reason, 'busy');
    const [alices, bobs] = await Promise.all([firstRead, secondRead]);
    assert.deepEqual(
      alices.items.map((item) => item.text),
      ['committed'],
    );
    assert.deepEqual(
      bobs.items.map((item) => item.text),
      ['other account'],
    );
  } finally {
    pending.resolve();
    await writer;
  }
  const after = await reader(context(alice), query);
  assert.deepEqual(
    after.items.map((item) => item.text),
    ['committed', 'uncommitted'],
  );
});

test('SQLite v2 shutdown closes admission and waits for an accepted write', async (t) => {
  const { storage, first } = await fixture(t);
  const staged = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const accepted = storage.transaction(context(alice), async (tx) => {
    await tx.put('events', { id: 'accepted', expectedRevision: null, value: {} }, 'events');
    staged.resolve();
    await finish.promise;
  });
  try {
    await Promise.race([staged.promise, accepted]);
    const closing = storage.close();
    await assert.rejects(
      storage.transaction(context(alice), (tx) =>
        tx.put('events', { id: 'closed', expectedRevision: null, value: {} }, 'events'),
      ),
      /storage_closed/,
    );
    assert.equal(first.files.events.database.isOpen, true);
    finish.resolve();
    await Promise.all([accepted, closing]);
    assert.equal(first.files.events.database.isOpen, false);
    const database = new DatabaseSync(first.files.events.path, { readOnly: true });
    try {
      assert.equal(database.prepare('SELECT id FROM event_records').get().id, 'accepted');
    } finally {
      database.close();
    }
  } finally {
    finish.resolve();
    await accepted;
  }
});
