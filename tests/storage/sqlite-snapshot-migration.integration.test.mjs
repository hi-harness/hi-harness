import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { link, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { copyStorage, verifyStorageMigration } from '../../packages/storage/dist/migration.js';
import {
  openSqliteStorage,
  sqliteV1StoragePlugin,
} from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { withRestoreCheckpoint } from '../../plugins/storage/sqlite/tests/legacy/dist/sqlite/migration-checkpoint.js';
import { createSqliteMigration } from '../../plugins/storage/sqlite/tests/legacy/dist/sqlite/migration.js';
import { testDirectory } from '../support/test-directory.mjs';

const format = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const body = Buffer.from(Array.from({ length: 150_000 }, (_, index) => index % 251));

async function openFixture(t, root, name, mode = 'create-or-adopt') {
  const databasePath = join(root, name + '.sqlite');
  const storage = await openSqliteStorage({ dataRoot: root, databasePath, exclusive: true }, mode);
  t.after(() => storage.close());
  const migration = await createSqliteMigration(storage, format);
  return { storage, migration };
}

function addRecord(database, id) {
  database
    .prepare(
      'INSERT INTO records(tenant,account,agent,collection,id,revision,value) VALUES(?,?,?,?,?,?,?)',
    )
    .run('t', 'a', 'g', 'migration-fixture', id, 1, JSON.stringify({ id }));
}

async function addProducts(storage) {
  await storage.runSqlite((database) => {
    database.exec('PRAGMA wal_autocheckpoint=0');
    addRecord(database, 'copied');
    database
      .prepare('INSERT INTO prompt_captures VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('t', 'a', 'g', 'p', 'prompt-1', 'observation', '2026-01-01', 'manual', '[]', body);
    database.exec(`
      INSERT INTO account_avatars VALUES ('tenant','account','fixture');
      INSERT INTO memory_recent_jsonl_imports(id,tenant,account,agent,import_key_hash)
        VALUES ('import','t','a','g','hash');
      INSERT INTO memory_recent_jsonl_chunks
        (row_id,import_id,tenant,account,agent,line,part,body,role,indexed_at) VALUES
        (1,'import','t','a','g',1,0,'index-hit','user',1),
        (500,'import','t','a','g',2,0,'deleted','user',2);
      INSERT INTO memory_recent_jsonl_fts(rowid,search_text) VALUES(1,'index-hit');
      DELETE FROM memory_recent_jsonl_chunks WHERE row_id=500;
    `);
  });
}

for (const method of ['logical', 'physical']) {
  test(`direct managed ${method} copy preserves WAL data and reuses the operation-owned target`, async (t) => {
    const root = await realpath(await testDirectory('storage-direct-copy-'));
    const { storage, migration } = await openFixture(t, root, 'source');
    await addProducts(storage);
    if (method === 'logical') {
      await storage.runSqlite((database) => {
        const insert = database.prepare('INSERT INTO output_index_scopes VALUES (?,?,?)');
        for (let index = 0; index < 520; index++)
          insert.run('tenant', 'account', `agent\0${index.toString().padStart(4, '0')}`);
      });
    }
    const start = { epoch: 'legacy-copy-source', sequence: 0 };
    await storage.replication.activate({ role: 'primary', start });
    const [registration] = await sqliteV1StoragePlugin.create();
    assert.equal(registration.canCopyManagedFrom(format, method), true);
    assert.equal(registration.canCopyManagedFrom({ ...format, formatVersion: 2 }, method), false);

    const context = {
      dataRoot: root,
      instanceId: 'standard-sqlite-1-002',
      mode: 'provision-managed',
      exclusive: true,
      managedOperationId: 'direct-copy',
    };
    const options = { ...(method === 'physical' && { method }) };
    const progress = [];
    const target = await registration.provisionManagedCopy({}, context, migration, {
      ...options,
      onProgress: (status) => progress.push(status),
    });
    t.after(() => target.close());
    assert.ok(progress.at(-1).completed > 0);
    if (method === 'physical') assert.equal(progress.at(-1).completed, progress.at(-1).total);
    else {
      const batches = progress.map(
        ({ completed }, index) => completed - (progress[index - 1]?.completed ?? 0),
      );
      assert.equal(batches.filter((size) => size === 256).length, 2);
    }
    const source = await migration.inspect();
    const identity = await target.migration.identify();
    assert.equal(await target.replication.state(), null);
    const check = await target.check();
    assert.equal(check.schemaVersion, source.schemaVersion);
    assert.equal(
      check.rowCount,
      source.datasets.reduce((total, dataset) => total + dataset.rowCount, 0),
    );
    assert.equal(check.mainBytes, (await stat(identity.location)).size);
    await verifyStorageMigration(migration, target.migration);
    await target.close();

    await assert.rejects(
      registration.provisionManagedCopy(
        {},
        { ...context, managedOperationId: 'other' },
        migration,
        options,
      ),
      /receipt does not match/,
    );
    await storage.runSqlite((database) => addRecord(database, 'retry'));
    const retried = await registration.provisionManagedCopy({}, context, migration, options);
    t.after(() => retried.close());
    assert.deepEqual(await retried.migration.identify(), identity);
    assert.equal(await retried.replication.state(), null);
    assert.equal((await storage.replication.state()).role, 'primary');
    await verifyStorageMigration(migration, retried.migration);
  });
}

test('report schema work before repairing an index on an already upgraded database', async (t) => {
  const root = await testDirectory('storage-repair-index-');
  const { storage } = await openFixture(t, root, 'existing');
  const expected = storage.schemaVersion;
  await storage.runSqlite((database) => database.exec('DROP INDEX records_inbox_event'));
  await storage.close();

  const progress = [];
  const options = {
    dataRoot: root,
    databasePath: storage.databasePath,
    exclusive: true,
    reportStartupMigration: async (stage) => progress.push(stage),
  };
  const repaired = await openSqliteStorage(options, 'reopen');
  t.after(() => repaired.close());
  assert.equal(repaired.schemaVersion, expected);
  assert.deepEqual(progress, [
    { phase: 'schema', completed: 0, total: 1 },
    { phase: 'schema', completed: 1, total: 1 },
  ]);
  await repaired.runSqlite((database) => {
    assert.ok(
      database.prepare("SELECT 1 FROM sqlite_schema WHERE name='records_inbox_event'").get(),
    );
  });
  await repaired.close();

  progress.length = 0;
  const reopened = await openSqliteStorage(options, 'reopen');
  t.after(() => reopened.close());
  assert.deepEqual(progress, []);
});

test('copy committed WAL data through bounded batches and preserve compound keys, BLOBs, FTS and sequences', async (t) => {
  const root = await testDirectory('storage-baseline-');
  const { storage: source, migration: exportSource } = await openFixture(t, root, 'source');
  const { storage: initialTarget, migration: importTarget } = await openFixture(t, root, 'target');
  await addProducts(source);
  assert.ok((await stat(source.databasePath + '-wal')).size > 0);

  const snapshot = await exportSource.snapshot();
  t.after(() => snapshot.close());
  assert.ok(snapshot.byteLength > 64 * 1024);
  let byteLength = 0;
  let batches = 0;
  for await (const batch of snapshot.bytes()) {
    assert.ok(batch.byteLength <= 64 * 1024);
    byteLength += batch.byteLength;
    batches += 1;
  }
  assert.equal(byteLength, snapshot.byteLength);
  assert.ok(batches > 1);
  for await (const [entry] of snapshot.readDataset('prompt_captures')) {
    assert.deepEqual(Buffer.from(entry.body), body);
  }
  await source.runSqlite((db) => addRecord(db, 'after-baseline'));
  assert.deepEqual(await importTarget.restore(snapshot), snapshot.fingerprint);
  assert.deepEqual(await importTarget.restore(snapshot), snapshot.fingerprint, 'idempotent retry');
  await initialTarget.close();
  const { storage: target, migration: targetWas } = await openFixture(t, root, 'target', 'reopen');
  assert.deepEqual(await targetWas.inspect(), snapshot.fingerprint);
  await target.runSqlite((database) => {
    assert.deepEqual(
      database
        .prepare('SELECT id FROM records ORDER BY id')
        .all()
        .map(({ id }) => id),
      ['copied'],
    );
    const capture = database.prepare("SELECT body FROM prompt_captures WHERE id='prompt-1'").get();
    assert.deepEqual(Buffer.from(capture.body), body);
    const match = database
      .prepare(
        "SELECT rowid FROM memory_recent_jsonl_fts WHERE memory_recent_jsonl_fts MATCH 'index'",
      )
      .get();
    assert.equal(match.rowid, 1);
    assert.throws(
      () => database.exec("INSERT INTO account_avatars VALUES ('tenant','account','repeat')"),
      /UNIQUE/,
    );
    const inserted = database
      .prepare(
        `
      INSERT INTO memory_recent_jsonl_chunks
        (import_id,tenant,account,agent,line,part,body,role,indexed_at)
      VALUES ('import','t','a','g',3,0,'after-copy','user',3)
    `,
      )
      .run();
    assert.equal(inserted.lastInsertRowid, 501);
  });
});

test('inspect the frozen backup on a worker while the source can accept a write', async (t) => {
  const root = await testDirectory('storage-background-snapshot-');
  const { storage, migration } = await openFixture(t, root, 'source');
  await addProducts(storage);

  let writeDuringInspection;
  const watch = createHook({
    init(_id, type) {
      if (type === 'WORKER')
        writeDuringInspection = Promise.resolve().then(() =>
          storage.runSqlite((db) => addRecord(db, 'during-inspection')),
        );
    },
  }).enable();
  let snapshot;
  try {
    snapshot = await migration.snapshot();
  } finally {
    watch.disable();
  }
  t.after(() => snapshot.close());
  assert.ok(writeDuringInspection, 'snapshot inspection runs on a worker');
  await writeDuringInspection;
  const count = (fingerprint) => fingerprint.datasets.find(({ id }) => id === 'records').rowCount;
  assert.equal(count(snapshot.fingerprint), 1);
  assert.equal(count(await migration.inspect()), 2);
});

test('yield to writes on the source between atomic copy batches on the destination', async (t) => {
  const root = await testDirectory('storage-background-restore-');
  const { storage: sourceStorage, migration: source } = await openFixture(t, root, 'source');
  const { storage: targetStorage, migration: target } = await openFixture(t, root, 'target');
  const extremeRowId = 9_007_199_254_741_009n;
  await sourceStorage.runSqlite((db) => {
    for (let index = 0; index < 700; index++) addRecord(db, String(index));
    const insert = db.prepare(
      "INSERT INTO records(rowid,tenant,account,agent,collection,id,revision,value) VALUES(?,'t','a','g','migration-fixture',?,1,'{}')",
    );
    insert.run(-10n, 'negative');
    insert.run(extremeRowId, 'large');
  });
  const snapshot = await source.snapshot();
  t.after(() => snapshot.close());

  const copying = Promise.withResolvers();
  let targetInTransaction;
  await targetStorage.runSqlite((database) => {
    targetInTransaction = () => database.isTransaction;
    database.function('test_copy_started', () => copying.resolve());
    database.exec(`
      CREATE TEMP TRIGGER migration_test_progress AFTER INSERT ON main.records
      BEGIN SELECT test_copy_started(); END;
    `);
  });
  const restore = target.restore(snapshot);
  try {
    await Promise.race([copying.promise, restore]);
    await sourceStorage.runSqlite((db) => addRecord(db, 'during-target-copy'));
    assert.equal(targetInTransaction(), true, 'copy is still in the destination transaction');
  } finally {
    await restore;
  }
  assert.deepEqual(await target.inspect(), snapshot.fingerprint);
  await targetStorage.runSqlite((db) => {
    const lookup = db.prepare(
      "SELECT rowid FROM records WHERE id IN ('negative','large') ORDER BY rowid",
    );
    lookup.setReadBigInts(true);
    assert.deepEqual(
      lookup.all().map(({ rowid }) => rowid),
      [-10n, extremeRowId],
    );
    assert.equal(
      db.prepare("SELECT 1 FROM records WHERE id='during-target-copy'").get(),
      undefined,
    );
  });
});

test('checkpoint a large restore off-thread while holding the target write lock', async (t) => {
  const root = await testDirectory('storage-background-checkpoint-');
  const { storage: source, migration: exportSource } = await openFixture(t, root, 'source');
  const { storage: target, migration: importTarget } = await openFixture(t, root, 'target');
  await source.runSqlite((database) => {
    const put = database.prepare(`
      INSERT INTO prompt_captures VALUES ('t', 'a', 'g', ?, ?, 'observation',
        '2026-01-01', 'manual', '[]', zeroblob(5 * 1024 * 1024))
    `);
    for (let index = 0; index < 14; index++) put.run(`p-${index}`, `capture-${index}`);
  });
  const snapshot = await exportSource.snapshot();
  t.after(() => snapshot.close());

  let workers = 0;
  let whileCheckpointing;
  const watch = createHook({
    init(_id, type) {
      if (type !== 'WORKER' || ++workers !== 2) return;
      whileCheckpointing = Promise.resolve().then(async () => {
        await source.runSqlite((db) => addRecord(db, 'during-checkpoint'));
        const second = new DatabaseSync(target.databasePath);
        try {
          assert.equal(second.prepare('SELECT count(*) AS n FROM prompt_captures').get().n, 14);
          assert.throws(() => addRecord(second, 'competing-writer'), /database is locked/);
        } finally {
          second.close();
        }
      });
    },
  }).enable();
  try {
    assert.deepEqual(await importTarget.restore(snapshot), snapshot.fingerprint);
  } finally {
    watch.disable();
  }
  assert.ok(whileCheckpointing, 'a separate worker checkpointed the restored target');
  await whileCheckpointing;
  assert.equal((await stat(target.databasePath + '-wal')).size, 0);
  assert.deepEqual(await importTarget.inspect(), snapshot.fingerprint);
  const second = new DatabaseSync(target.databasePath);
  try {
    assert.throws(
      () => second.prepare('SELECT count(*) FROM prompt_captures').get(),
      /database is locked/,
    );
  } finally {
    second.close();
  }
});

test('invalidate the target if a competing reader prevents regaining its exclusive lock', async (t) => {
  const root = await testDirectory('storage-checkpoint-ownership-');
  const { storage: target, migration } = await openFixture(t, root, 'target');
  const identity = await migration.identify();
  await target.runSqlite((database) => database.exec('PRAGMA busy_timeout=10'));

  let reader;
  let queued;
  const watch = createHook({
    init(_id, type) {
      if (type !== 'WORKER') return;
      queued = Promise.resolve().then(async () => {
        reader = new DatabaseSync(target.databasePath);
        reader.exec('BEGIN');
        assert.ok(reader.prepare("SELECT 1 FROM records WHERE id='committed'").get());
        await assert.rejects(
          target.runSqlite((db) => addRecord(db, 'queued')),
          /storage_closed/,
        );
      });
    },
  }).enable();
  try {
    await assert.rejects(
      target.runSqliteControl((database) =>
        withRestoreCheckpoint(database, identity, 64 * 1024 * 1024, async () => {
          addRecord(database, 'committed');
        }),
      ),
      /storage_migration_checkpoint_owner_lost/,
    );
    assert.ok(queued);
    await queued;
    await assert.rejects(
      target.runSqlite((db) => addRecord(db, 'after')),
      /storage_closed/,
    );
    await target.close();
  } finally {
    watch.disable();
    reader?.close();
  }
  const { storage: reopened } = await openFixture(t, root, 'target', 'reopen');
  await reopened.runSqlite((database) => {
    const rows = database.prepare('SELECT id FROM records ORDER BY id').all();
    assert.deepEqual(
      rows.map(({ id }) => id),
      ['committed'],
    );
  });
});

test('reject invalid snapshot chunks and checksums before changing the destination', async (t) => {
  const root = await testDirectory('storage-snapshot-invalid-');
  const { storage, migration: source } = await openFixture(t, root, 'source');
  const { migration: target } = await openFixture(t, root, 'target');
  await addProducts(storage);
  const before = await target.inspect();
  const snapshot = await source.snapshot();
  t.after(() => snapshot.close());

  await assert.rejects(
    target.restore({ ...snapshot, sha256: '0'.repeat(64) }),
    /storage_migration_snapshot_checksum_mismatch/,
  );
  await assert.rejects(
    target.restore({
      ...snapshot,
      async *bytes() {
        yield new Uint8Array(64 * 1024 + 1);
      },
    }),
    /storage_migration_invalid_snapshot_chunk/,
  );
  await assert.rejects(
    target.restore({
      ...snapshot,
      fingerprint: { ...snapshot.fingerprint, sha256: '1'.repeat(64) },
    }),
    /storage_migration_snapshot_fingerprint_mismatch/,
  );
  assert.deepEqual(await target.inspect(), before);
});

test('replace only a proven inactive destination and roll back partial writes on failure', async (t) => {
  const root = await testDirectory('storage-snapshot-rollback-');
  const { storage: sourceStorage, migration: source } = await openFixture(t, root, 'source');
  const { storage: initialTarget, migration: target } = await openFixture(t, root, 'target');
  await addProducts(sourceStorage);
  await initialTarget.runSqlite((database) => {
    addRecord(database, 'existing');
    database.exec("INSERT INTO account_avatars VALUES ('tenant','account','old-avatar')");
  });
  const old = await target.inspect();
  const snapshot = await source.snapshot();
  t.after(() => snapshot.close());
  await assert.rejects(target.restore(snapshot), /storage_migration_target_not_empty/);
  await assert.rejects(
    target.restore(snapshot, { expectedTarget: snapshot.fingerprint }),
    /storage_migration_target_changed/,
  );
  await initialTarget.runSqlite((database) =>
    database.exec(`
      CREATE TEMP TRIGGER migration_test_abort BEFORE INSERT ON main.records WHEN NEW.id='copied'
      BEGIN SELECT RAISE(ABORT, 'fixture_import_failure'); END;
    `),
  );
  await assert.rejects(target.restore(snapshot, { expectedTarget: old }), /fixture_import_failure/);
  assert.deepEqual(await target.inspect(), old);

  await initialTarget.close();
  const { storage: reopened, migration: retry } = await openFixture(t, root, 'target', 'reopen');
  assert.deepEqual(await retry.inspect(), old);
  const evidence = await copyStorage(source, retry, { expectedTarget: old });
  assert.deepEqual(evidence.fingerprint, await source.inspect());
  assert.deepEqual(await retry.inspect(), evidence.fingerprint);
  assert.deepEqual(await retry.restore(snapshot, { expectedTarget: old }), evidence.fingerprint);

  await reopened.runSqlite((database) => addRecord(database, 'reverse-copy'));
  const reverse = await copyStorage(retry, source, { expectedTarget: evidence.fingerprint });
  assert.deepEqual(await source.inspect(), reverse.fingerprint);
});

test('registered SQLite stores expose migration and refuse path and file aliases', async (t) => {
  const root = await testDirectory('storage-snapshot-alias-');
  const [registration] = await sqliteV1StoragePlugin.create();
  const original = await registration.create(
    {},
    {
      dataRoot: root,
      instanceId: 'standard-sqlite-1-001',
      mode: 'create-or-adopt',
      exclusive: true,
    },
  );
  t.after(() => original.close());
  const target = await registration.create(
    {},
    {
      dataRoot: root,
      instanceId: 'standard-sqlite-1-002',
      mode: 'create-or-adopt',
      exclusive: true,
    },
  );
  t.after(() => target.close());
  const evidence = await copyStorage(original.migration, target.migration);
  assert.notEqual(evidence.sourceIdentity.location, evidence.targetIdentity.location);
  await assert.rejects(
    copyStorage(original.migration, original.migration),
    /storage_migration_alias/,
  );
  const alias = join(root, 'hard-link.sqlite');
  await link(original.storage.databasePath, alias);
  try {
    await assert.rejects(
      registration.create(
        { databasePath: alias },
        {
          dataRoot: root,
          instanceId: 'standard-sqlite-1-003',
          mode: 'create-or-adopt',
          exclusive: true,
        },
      ),
      /multiple hard links/,
    );
    await assert.rejects(original.migration.identify(), /existing private regular file/);
  } finally {
    await unlink(alias);
  }
});

test('copy records from a released legacy schema after explicit ownership upgrade', async (t) => {
  const root = await testDirectory('storage-snapshot-legacy-');
  const databasePath = join(root, 'old.sqlite');
  const legacy = new DatabaseSync(databasePath);
  try {
    legacy.exec(
      await readFile(new URL('../fixtures/storage/release-v3.sql', import.meta.url), 'utf8'),
    );
    legacy
      .prepare('INSERT INTO records VALUES (?,?,?,?,?,?)')
      .run('tenant', 'legacy-space', 'events', 'legacy-event', 2, '{"preserved":true}');
  } finally {
    legacy.close();
  }
  const scope = { tenantId: 'tenant', accountId: 'account', agentId: 'agent' };
  const upgraded = await openSqliteStorage(
    {
      dataRoot: root,
      databasePath,
      legacyScope: scope,
      legacyWorkspaceId: 'legacy-space',
      exclusive: true,
    },
    'create-or-adopt',
  );
  t.after(() => upgraded.close());
  const migrated = await createSqliteMigration(upgraded, format);
  const { storage: target, migration: receiver } = await openFixture(t, root, 'new');
  const result = await copyStorage(migrated, receiver);
  assert.equal(result.fingerprint.schemaVersion, upgraded.schemaVersion);
  await target.runSqlite((database) => {
    const row = database
      .prepare('SELECT tenant,account,agent,revision,value FROM records WHERE id=?')
      .get('legacy-event');
    assert.deepEqual(
      { ...row },
      {
        tenant: 'tenant',
        account: 'account',
        agent: 'agent',
        revision: 2,
        value: '{"preserved":true}',
      },
    );
  });
});

test('refuse targets missing a persistent output trigger or required index', async (t) => {
  const root = await testDirectory('storage-schema-evidence-');
  const { storage: sourceStorage, migration: source } = await openFixture(t, root, 'source');
  const { storage: targetStorage, migration: target } = await openFixture(t, root, 'target');
  await addProducts(sourceStorage);
  const snapshot = await source.snapshot();
  t.after(() => snapshot.close());

  // Keep the replacement evidence current: a durable trigger change is independently unsafe.
  const trigger = await targetStorage.runSqlite((database) => {
    const sql = database
      .prepare("SELECT sql FROM sqlite_schema WHERE name='output_put_0'")
      .get().sql;
    database.exec('DROP TRIGGER output_put_0');
    return sql;
  });
  const withoutTrigger = await target.inspect();
  assert.notEqual(withoutTrigger.sha256, snapshot.fingerprint.sha256);
  await assert.rejects(
    target.restore(snapshot, { expectedTarget: withoutTrigger }),
    /storage_migration_schema_mismatch/,
  );
  assert.deepEqual(await target.inspect(), withoutTrigger);

  const index = await targetStorage.runSqlite((database) => {
    database.exec(trigger);
    const sql = database
      .prepare("SELECT sql FROM sqlite_schema WHERE name='output_duplicate'")
      .get().sql;
    database.exec('DROP INDEX output_duplicate');
    return sql;
  });
  await assert.rejects(
    target.restore(snapshot, { expectedTarget: await target.inspect() }),
    /storage_migration_schema_mismatch/,
  );

  await targetStorage.runSqlite((database) => database.exec(index));
  assert.deepEqual(await target.restore(snapshot), snapshot.fingerprint);
  await targetStorage.runSqlite((database) => {
    database
      .prepare(
        'INSERT INTO records(tenant,account,agent,collection,id,revision,value) VALUES(?,?,?,?,?,?,?)',
      )
      .run('t', 'a', 'g', 'output-requests', 'new-output', 1, '{}');
    assert.equal(
      database.prepare('SELECT id FROM output_index WHERE id=?').get('new-output')?.id,
      'new-output',
    );
  });
});

test('include column constraints and generated expressions in schema evidence', async (t) => {
  const root = await testDirectory('storage-table-evidence-');
  const { storage: sourceStorage, migration: source } = await openFixture(t, root, 'source');
  const { storage: targetStorage, migration: target } = await openFixture(t, root, 'target');
  const definition =
    'CREATE TABLE application_generated(value TEXT NOT NULL CHECK(length(value) > 0), ' +
    'derived TEXT GENERATED ALWAYS AS (upper(value)) STORED)';
  await sourceStorage.runSqlite((database) => {
    database.exec(definition);
    database.exec("INSERT INTO application_generated(value) VALUES ('test')");
  });
  const snapshot = await source.snapshot();
  t.after(() => snapshot.close());

  for (const alteredDefinition of [
    definition.replace('upper(value)', 'lower(value)'),
    definition.replace('length(value) > 0', 'length(value) >= 0'),
  ]) {
    await targetStorage.runSqlite((database) => {
      database.exec('DROP TABLE IF EXISTS application_generated');
      database.exec(alteredDefinition);
    });
    await assert.rejects(
      target.restore(snapshot, { expectedTarget: await target.inspect() }),
      /storage_migration_schema_mismatch/,
    );
  }
  await targetStorage.runSqlite((database) => {
    database.exec('DROP TABLE application_generated');
    database.exec(definition);
  });
  assert.deepEqual(await target.restore(snapshot), snapshot.fingerprint);
  await targetStorage.runSqlite((database) => {
    assert.equal(
      database.prepare('SELECT derived FROM application_generated').get().derived,
      'TEST',
    );
  });
});

test('preserve raw TEXT through copy and detect drift after an embedded NUL', async (t) => {
  const root = await testDirectory('storage-text-evidence-');
  const { storage: sourceStorage, migration: source } = await openFixture(t, root, 'source');
  const { storage: targetStorage, migration: target } = await openFixture(t, root, 'target');
  await sourceStorage.runSqlite((database) =>
    database.exec(
      "INSERT INTO account_avatars VALUES ('tenant','account',CAST(x'610062' AS TEXT))",
    ),
  );
  const snapshot = await source.snapshot();
  t.after(() => snapshot.close());
  for await (const [row] of snapshot.readDataset('account_avatars')) {
    assert.equal(row.data_url, 'a\0b');
  }
  const published = await target.restore(snapshot);
  const raw = (database) =>
    database.prepare('SELECT hex(CAST(data_url AS BLOB)) AS bytes FROM account_avatars').get()
      .bytes;
  assert.equal(await targetStorage.runSqlite(raw), '610062');

  await targetStorage.runSqlite((database) =>
    database.exec("UPDATE account_avatars SET data_url=CAST(x'610063' AS TEXT)"),
  );
  const changed = await target.inspect();
  assert.notEqual(changed.sha256, published.sha256);
  await assert.rejects(
    target.restore(snapshot, { expectedTarget: published }),
    /storage_migration_target_changed/,
  );
  assert.equal(await targetStorage.runSqlite(raw), '610063');

  await sourceStorage.runSqlite((database) =>
    database.exec("UPDATE account_avatars SET data_url=CAST(x'FF00' AS TEXT)"),
  );
  const invalidText = await source.snapshot();
  t.after(() => invalidText.close());
  await assert.rejects(async () => {
    for await (const _batch of invalidText.readDataset('account_avatars')) {
      assert.fail('Invalid UTF-8 was returned as a logical row');
    }
  }, /storage_migration_invalid_text_encoding/);
  assert.deepEqual(
    await target.restore(invalidText, { expectedTarget: changed }),
    invalidText.fingerprint,
  );
  assert.equal(await targetStorage.runSqlite(raw), 'FF00');
});
