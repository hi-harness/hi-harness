import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createSqliteMigration } from '../../plugins/storage/sqlite/tests/legacy/dist/sqlite/migration.js';
import { SqliteReplication } from '../../packages/sqlite-replication/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const format = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const scope = { tenantId: 'tenant', accountId: 'account', agentId: 'agent' };
const context = { scope, principalId: 'principal' };
const initial = { epoch: 'primary-a', sequence: 0 };
const next = { epoch: 'primary-b', sequence: 0 };

async function fixture(t, root, name, mode = 'create-or-adopt', exclusive = true) {
  const storage = await openSqliteStorage(
    { dataRoot: root, databasePath: join(root, name + '.sqlite'), exclusive },
    mode,
  );
  t.after(() => storage.close());
  return { storage, migration: await createSqliteMigration(storage, format) };
}

async function pair(t) {
  const root = await testDirectory('storage-replication-');
  const source = await fixture(t, root, 'source');
  const target = await fixture(t, root, 'target');
  await source.storage.replication.activate({ role: 'primary', start: initial });
  const snapshot = await source.migration.snapshot();
  try {
    assert.deepEqual(snapshot.replicationPoint, initial);
    await assert.rejects(
      target.migration.restore({ ...snapshot, replicationPoint: { ...initial, sequence: 1 } }),
      /storage_migration_snapshot_checkpoint_mismatch/,
    );
    await target.migration.restore(snapshot);
    await target.storage.replication.activate({
      role: 'follower',
      start: snapshot.replicationPoint,
    });
  } finally {
    await snapshot.close();
  }
  return { root, source, target };
}

function record(storage, id, value) {
  return storage.transaction(context, (transaction) =>
    transaction.put('replication-fixture', { id, expectedRevision: null, value }),
  );
}

test('replicate an update and deletion of a large existing record', async (t) => {
  const bytes = 50_673_772;
  function open(role, size) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec('CREATE TABLE records(value TEXT)');
    db.prepare("INSERT INTO records VALUES (replace(hex(zeroblob(?)), '0', 'a'))").run(size / 2);
    const replication = new SqliteReplication(db, true);
    replication.activate({ role, start: initial });
    return { db, replication };
  }
  const primary = open('primary', bytes);
  const follower = open('follower', bytes);
  const divergent = open('follower', 2);

  await primary.replication.capture(() =>
    primary.db
      .prepare("UPDATE records SET value=replace(hex(zeroblob(?)), '0', 'b')")
      .run(bytes / 2),
  );
  assert.throws(
    () => primary.replication.read(initial, { maxBytes: 64 * 1024 * 1024 + 1 }),
    /storage_replication_invalid_page/,
  );
  const updated = { ...initial, sequence: 1 };
  {
    const [frame] = primary.replication.read(initial).frames;
    assert.deepEqual(frame.point, updated);
    assert.ok(frame.data.length > 128 * 1024 * 1024);
    assert.throws(() => divergent.replication.apply(frame), /storage_replication_row_diverged/);
    assert.deepEqual(divergent.replication.state().point, initial);
    assert.deepEqual(follower.replication.apply(frame), updated);
    assert.deepEqual(follower.replication.apply(frame), updated);
    const row = follower.db
      .prepare('SELECT length(value) AS bytes, substr(value, -1) AS last FROM records')
      .get();
    assert.deepEqual({ ...row }, { bytes, last: 'b' });
  }
  primary.replication.prune(updated);

  await primary.replication.capture(() => primary.db.exec('DELETE FROM records'));
  const [deletion] = primary.replication.read(updated).frames;
  assert.deepEqual(follower.replication.apply(deletion), { ...initial, sequence: 2 });
  assert.equal(follower.db.prepare('SELECT count(*) AS count FROM records').get().count, 0);
});

test('capture complete transactions, including derived search rows, exact BLOBs and 64-bit values', async (t) => {
  const { source, target } = await pair(t);
  const primary = source.storage;
  const follower = target.storage;
  const datasets = await primary.replication.projectableDatasets();
  assert.ok(datasets.includes('records'));
  assert.ok(!datasets.includes('memory_recent_jsonl_fts'));
  assert.ok(!datasets.includes('sqlite_sequence'));
  await assert.rejects(
    follower.runSqlite((db) => {
      assert.equal(db.prepare('PRAGMA query_only').get().query_only, 1);
      db.exec("INSERT INTO memory_recent_jsonl_fts VALUES('unpublished')");
    }),
    /readonly database/,
  );
  await assert.rejects(
    primary.runSqlite((db) =>
      db.exec(`
      INSERT INTO records(tenant,account,agent,collection,id,revision,value)
        VALUES('tenant','account','agent','replication-fixture','early-commit',1,'{}');
      INSERT INTO memory_recent_jsonl_fts VALUES('early commit FTS');
      COMMIT;
    `),
    ),
    /FOREIGN KEY constraint failed/,
  );
  await primary.runSqlite((db) => {
    assert.equal(db.prepare("SELECT id FROM records WHERE id='early-commit'").get(), undefined);
    assert.equal(db.prepare('SELECT rowid FROM memory_recent_jsonl_fts').get(), undefined);
  });
  await assert.rejects(
    primary.transaction(context, async (transaction) => {
      await transaction.put('replication-fixture', {
        id: 'rollback',
        expectedRevision: null,
        value: { rolledBack: true },
      });
      throw new Error('abort fixture');
    }),
    /abort fixture/,
  );
  assert.deepEqual(await primary.replication.read(initial), { head: initial, frames: [] });
  const body = Buffer.from([0, 255, 40, 12]);
  await primary.runSqlite((db) => {
    db.exec(`
      INSERT INTO memory_recent_jsonl_imports(id,tenant,account,agent,import_key_hash)
        VALUES ('import','tenant','account','agent','hash');
      INSERT INTO memory_recent_jsonl_chunks
        (row_id,import_id,tenant,account,agent,line,part,body,role,indexed_at) VALUES
        (500,'import','tenant','account','agent',1,0,'user text','user',1);
      INSERT INTO memory_recent_jsonl_fts(rowid,search_text) VALUES(500,'exported token');
      INSERT INTO account_avatars VALUES ('tenant','account',CAST(X'80FF' AS TEXT));
    `);
    db.prepare('INSERT INTO prompt_captures VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'tenant',
      'account',
      'agent',
      'principal',
      'capture',
      'run',
      '2026-01-01',
      'manual',
      '[]',
      body,
    );
    db.prepare(
      'INSERT INTO records(tenant,account,agent,collection,id,revision,value) VALUES(?,?,?,?,?,?,?)',
    ).run(
      'tenant',
      'account',
      'agent',
      'replication-fixture',
      'large-revision',
      9223372036854775807n,
      '{}',
    );
  });
  await primary.transaction(context, async (transaction) => {
    await transaction.put('replication-fixture', {
      id: 'separate',
      expectedRevision: null,
      value: { after: true },
    });
    await transaction.put('output-requests', {
      id: 'derived',
      expectedRevision: null,
      value: { status: 'accepted', principalId: 'principal', version: 1 },
    });
  });
  const first = await primary.replication.read(initial, { maxFrames: 1, maxBytes: 1 });
  assert.equal(first.head.sequence, 2);
  assert.equal(first.frames.length, 1, 'complete frame is not split at the page limit');
  const [frame] = first.frames;
  await assert.rejects(
    primary.replication.project(frame, ['memory_recent_jsonl_fts']),
    /storage_replication_invalid_dataset/,
  );
  const projected = await primary.replication.project(frame, ['prompt_captures', 'records']);
  assert.equal(projected.length, 2);
  assert.deepEqual(
    Buffer.from(projected.find(({ dataset }) => dataset === 'prompt_captures').after.body),
    body,
  );
  assert.equal(
    projected.find(({ dataset }) => dataset === 'records').after.revision,
    9223372036854775807n,
  );
  assert.equal(
    await follower.runSqlite((db) => db.prepare('SELECT count(*) AS n FROM records').get().n),
    0,
  );
  const second = (await primary.replication.read(frame.point)).frames[0];
  await assert.rejects(follower.replication.apply(second), /storage_replication_gap/);
  await assert.rejects(
    follower.replication.apply({ ...frame, sha256: 'bogus' }),
    /storage_replication_invalid_frame/,
  );
  assert.deepEqual(await follower.replication.apply(frame), frame.point);
  assert.deepEqual(await follower.replication.apply(frame), frame.point);
  assert.deepEqual(await follower.replication.apply(second), second.point);
  // Exercise a logical FTS-only change, without a corresponding parent-row mutation.
  await primary.runSqlite((db) =>
    db.exec("UPDATE memory_recent_jsonl_fts SET search_text='updated token' WHERE rowid=500"),
  );
  const [updated] = (await primary.replication.read(second.point)).frames;
  await follower.runSqlite((db) => {
    assert.equal(
      db
        .prepare(
          "SELECT rowid FROM memory_recent_jsonl_fts WHERE memory_recent_jsonl_fts MATCH 'exported'",
        )
        .get().rowid,
      500,
    );
    assert.equal(
      db.prepare('SELECT hex(CAST(data_url AS BLOB)) AS bytes FROM account_avatars').get().bytes,
      '80FF',
    );
  });
  await follower.replication.apply(updated);
  await follower.runSqlite((db) => {
    assert.equal(
      db
        .prepare(
          "SELECT rowid FROM memory_recent_jsonl_fts WHERE memory_recent_jsonl_fts MATCH 'updated'",
        )
        .get().rowid,
      500,
    );
    assert.equal(
      db.prepare("SELECT status FROM output_index WHERE id='derived'").get().status,
      'accepted',
    );
  });
  await primary.runSqlite((db) =>
    db.exec(
      "DELETE FROM memory_recent_jsonl_chunks WHERE row_id=500; DELETE FROM records WHERE id='large-revision'",
    ),
  );
  const [removed] = (await primary.replication.read(updated.point)).frames;
  await follower.replication.apply(removed);
  await follower.runSqlite((db) => {
    assert.equal(
      db
        .prepare(
          "SELECT rowid FROM memory_recent_jsonl_fts WHERE memory_recent_jsonl_fts MATCH 'exported'",
        )
        .get(),
      undefined,
    );
    assert.equal(
      db.prepare("SELECT seq FROM sqlite_sequence WHERE name='memory_recent_jsonl_chunks'").get()
        .seq,
      500,
    );
  });
  assert.deepEqual(await target.migration.inspect(), await source.migration.inspect());
  await primary.replication.prune(removed.point);
  await assert.rejects(primary.replication.read(initial), /storage_replication_gap/);
});

test('primary transaction reads do not append to the main WAL', async (t) => {
  const { source } = await pair(t);
  const primary = source.storage;
  await record(primary, 'read-only', { present: true });
  const before = await primary.replication.state();
  await primary.runSqliteControl((db) => {
    db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA main.wal_checkpoint(TRUNCATE)');
  });
  for (let index = 0; index < 50; index++) {
    const row = await primary.transaction(context, (transaction) =>
      transaction.get('replication-fixture', 'read-only'),
    );
    assert.deepEqual(row?.value, { present: true });
  }
  const checkpoint = await primary.runSqliteControl((db) =>
    db.prepare('PRAGMA main.wal_checkpoint(PASSIVE)').get(),
  );
  assert.equal(checkpoint.log, 0);
  assert.deepEqual(await primary.replication.state(), before);
});

test('reverse fan-out survives close and reopen, and non-exclusive access cannot write a configured database', async (t) => {
  const { root, source, target } = await pair(t);
  await record(source.storage, 'before-switch', { from: 'source' });
  const [frame] = (await source.storage.replication.read(initial)).frames;
  await target.storage.replication.apply(frame);
  await source.storage.replication.prune(frame.point);
  await source.storage.close();
  await target.storage.close();
  await assert.rejects(
    fixture(t, root, 'source', 'reopen', false),
    /storage_replication_requires_exclusive/,
  );
  // A raw handle supplies no connection-local authorization even when the original owner has stopped.
  const raw = new DatabaseSync(join(root, 'source.sqlite'));
  try {
    assert.throws(
      () => raw.exec("DELETE FROM records WHERE id='before-switch'"),
      /replication_writable|write_fenced/,
    );
  } finally {
    raw.close();
  }

  const reopenedSource = await fixture(t, root, 'source', 'reopen');
  const reopenedTarget = await fixture(t, root, 'target', 'reopen');
  assert.deepEqual(await reopenedTarget.storage.replication.apply(frame), frame.point);
  await assert.rejects(
    reopenedTarget.storage.replication.activate({ role: 'primary', start: next }),
    /checkpoint_conflict/,
  );
  await reopenedSource.storage.replication.activate({
    role: 'follower',
    start: next,
    expected: frame.point,
  });
  await reopenedTarget.storage.replication.activate({
    role: 'primary',
    start: next,
    expected: frame.point,
  });
  for (const { storage } of [reopenedSource, reopenedTarget]) {
    await storage.runSqlite((db) => {
      assert.equal(db.prepare('SELECT count(*) AS n FROM hh_storage_replication_frame').get().n, 0);
      assert.equal(
        db.prepare('SELECT count(*) AS n FROM hh_storage_replication_receipt').get().n,
        0,
      );
    });
  }
  await assert.rejects(
    reopenedSource.storage.replication.activate({
      role: 'primary',
      start: initial,
      expected: next,
    }),
    /epoch_conflict/,
  );
  await assert.rejects(record(reopenedSource.storage, 'stale-writer', {}), /readonly database/);
  assert.deepEqual(
    await reopenedSource.storage.transaction(context, (transaction) =>
      transaction.get('replication-fixture', 'before-switch'),
    ),
    { id: 'before-switch', revision: 1, value: { from: 'source' } },
  );
  await record(reopenedTarget.storage, 'after-switch', { from: 'target' });
  const [reverse] = (await reopenedTarget.storage.replication.read(next)).frames;
  await assert.rejects(reopenedSource.storage.replication.apply(frame), /epoch_mismatch/);
  await reopenedSource.storage.replication.apply(reverse);
  assert.deepEqual(
    await reopenedSource.migration.inspect(),
    await reopenedTarget.migration.inspect(),
  );
});

test('followers retain recent replay receipts and fail closed after compaction', async (t) => {
  const { source, target } = await pair(t);
  for (let index = 0; index < 130; index++) await record(source.storage, String(index), { index });
  const first = (await source.storage.replication.read(initial, { maxFrames: 128 })).frames;
  for (const frame of first) await target.storage.replication.apply(frame);
  const tail = (await source.storage.replication.read(first.at(-1).point)).frames;
  for (const frame of tail) await target.storage.replication.apply(frame);
  const head = tail.at(-1);
  assert.deepEqual(await target.storage.replication.apply(head), head.point);
  await assert.rejects(
    target.storage.replication.apply(first[0]),
    /storage_replication_receipt_compacted/,
  );
  assert.equal((await target.storage.replication.state()).retainedAfter, 2);
  assert.equal(
    await target.storage.runSqlite(
      (db) => db.prepare('SELECT count(*) AS n FROM hh_storage_replication_receipt').get().n,
    ),
    128,
  );
});
