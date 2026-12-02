import assert from 'node:assert/strict';
import { testDirectory } from './support/test-directory.mjs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteStorage } from '../packages/storage/dist/index.js';

const context = {
  scope: { tenantId: 'local', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
const names = ['records_inbox_target_time', 'records_inbox_event', 'records_delivery_target'];
async function fixture() {
  const dataRoot = await testDirectory('hh-event-index-');
  return { dataRoot, deferEventQueueIndexes: true };
}

test('deferred indexes survive interruption and retry missing indexes even at current schema version', async (t) => {
  const options = await fixture();
  let storage = await openSqliteStorage(options);
  t.after(() => storage.close());
  assert.equal(storage.schemaVersion, 35);
  assert.equal(storage.eventQueueIndexesReady, false);
  await assert.rejects(
    storage.ensureEventQueueIndexes((completed) => {
      if (completed === 1) throw new Error('interrupted after commit');
    }),
    /interrupted/,
  );
  assert.equal(storage.eventQueueIndexesReady, false);
  await storage.close();
  storage = await openSqliteStorage(options);
  const present = await storage.runSqlite((db) =>
    db.prepare('SELECT name FROM sqlite_schema WHERE name IN (?,?,?)').all(...names),
  );
  assert.deepEqual(
    present.map((row) => row.name),
    [names[0]],
  );
  const progress = [];
  await Promise.all([
    storage.ensureEventQueueIndexes((completed, total) => progress.push([completed, total])),
    storage.ensureEventQueueIndexes(),
  ]);
  assert.deepEqual(progress, [
    [1, 3],
    [2, 3],
    [2, 3],
    [3, 3],
  ]);
  assert.equal(storage.eventQueueIndexesReady, true);
  await storage.ensureEventQueueIndexes(() => assert.fail('ready indexes must skip DDL/progress'));
});

test('DDL failure rolls back only its index and preserves event records and committed indexes', async (t) => {
  const storage = await openSqliteStorage(await fixture());
  t.after(() => storage.close());
  const event = {
    target: { type: 'goal_session', id: 'goal-1' },
    enqueuedAt: '2026-11-27T00:00:00Z',
    eventId: 'event-1',
    tag: 'message',
    body: 'preserve original event',
  };
  await storage.transaction(context, (tx) =>
    tx.put('event_inbox', { id: 'inbox-1', expectedRevision: null, value: event }),
  );
  const original = DatabaseSync.prototype.exec;
  const injected = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('CREATE INDEX IF NOT EXISTS records_inbox_event'))
      throw new Error('simulated disk failure');
    return original.call(this, sql);
  });
  await assert.rejects(storage.ensureEventQueueIndexes(), /simulated disk failure/);
  assert.equal(storage.eventQueueIndexesReady, false);
  assert.deepEqual(
    await storage.runSqlite((db) =>
      names.map((name) =>
        Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name)),
      ),
    ),
    [true, false, false],
  );
  assert.deepEqual(
    (await storage.transaction(context, (tx) => tx.get('event_inbox', 'inbox-1'))).value,
    event,
  );
  injected.mock.restore();
  await storage.ensureEventQueueIndexes();
  assert.equal(storage.eventQueueIndexesReady, true);
});
