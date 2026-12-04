import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createSqliteMigration } from '../../plugins/storage/sqlite/tests/legacy/dist/sqlite/migration.js';
import { SqliteReplication } from '../../packages/sqlite-replication/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const format = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const scope = { tenantId: 'tenant', accountId: 'account', agentId: 'agent' };
const context = { scope, principalId: 'principal' };

async function group(t) {
  const root = await testDirectory('storage-synchronous-');
  const stores = await Promise.all(
    ['a', 'b', 'c'].map((name) =>
      openSqliteStorage({
        dataRoot: root,
        databasePath: join(root, name + '.sqlite'),
        exclusive: true,
      }),
    ),
  );
  t.after(() => Promise.all(stores.map((store) => store.close())));
  return stores;
}

async function makePrimary(source, targets) {
  await Promise.all(targets.map((target) => target.synchronousWrites.configure({ role: 'peer' })));
  await source.synchronousWrites.configure({
    role: 'primary',
    targets: targets.map((target) => target.synchronousWrites),
  });
}

function put(storage, id, expectedRevision, value) {
  return storage.transaction(context, (transaction) =>
    transaction.put('synchronous-fixture', { id, expectedRevision, value }),
  );
}

function get(storage, id) {
  return storage.transaction(context, (transaction) => transaction.get('synchronous-fixture', id));
}

test('standards apply exact account, business, FTS, and sequence writes before acknowledging', async (t) => {
  const [a, b, c] = await group(t);
  await makePrimary(a, [b, c]);
  const peerVersions = b.goals.versions(scope, context.principalId);
  await a.runSqlite((db) => {
    db.exec(`
      INSERT INTO accounts (tenant_id,account_id,username,password_hash,created_at)
        VALUES ('tenant','account','owner','pass','2026-01-01T00:00:00.000Z');
      INSERT INTO account_sessions
        VALUES ('session','tenant','account','2027-01-01T00:00:00.000Z');
      INSERT INTO memory_recent_jsonl_imports(id,tenant,account,agent,import_key_hash)
        VALUES ('import','tenant','account','agent','hash');
      INSERT INTO memory_recent_jsonl_chunks
        (row_id,import_id,tenant,account,agent,line,part,body,role,indexed_at) VALUES
        (500,'import','tenant','account','agent',1,0,'user text','user',1);
      INSERT INTO memory_recent_jsonl_fts(rowid,search_text) VALUES(500,'search token');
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
      Buffer.from([0, 255, 12]),
    );
    db.prepare(
      'INSERT INTO records(tenant,account,agent,collection,id,revision,value) VALUES(?,?,?,?,?,?,?)',
    ).run('tenant', 'account', 'agent', 'synchronous-fixture', 'large', 9223372036854775807n, '{}');
  });
  await a.transaction(context, (transaction) =>
    transaction.put('output-requests', {
      id: 'derived',
      expectedRevision: null,
      value: { status: 'accepted', principalId: 'principal', version: 1 },
    }),
  );
  assert.notDeepEqual(b.goals.versions(scope, context.principalId), peerVersions);
  await assert.rejects(put(b, 'bypass', null, {}), /readonly database/);
  await a.runSqlite((db) => {
    db.exec("UPDATE memory_recent_jsonl_fts SET search_text='updated token' WHERE rowid=500");
    db.exec(
      'DELETE FROM memory_recent_jsonl_chunks WHERE row_id=500; DELETE FROM account_sessions',
    );
  });
  const source = await createSqliteMigration(a, format);
  const expected = await source.inspect();
  for (const peer of [b, c]) {
    assert.deepEqual(await (await createSqliteMigration(peer, format)).inspect(), expected);
    assert.equal(await peer.replication.state(), null);
    assert.equal(
      await peer.runSqlite(
        (db) =>
          db
            .prepare("SELECT count(*) AS n FROM main.sqlite_schema WHERE name LIKE 'hh_storage_%'")
            .get().n,
      ),
      0,
    );
  }
  assert.equal(await a.replication.state(), null);

  await makePrimary(b, [a, c]);
  await put(b, 'after-switch', null, { from: 'b' });
  assert.deepEqual((await get(a, 'after-switch')).value, { from: 'b' });
  assert.deepEqual((await get(c, 'after-switch')).value, { from: 'b' });
});

test('a divergent peer aborts the source and every prepared peer', async (t) => {
  const [a, b, c] = await group(t);
  await makePrimary(a, [b, c]);
  const first = await put(a, 'diverged', null, { status: 'original' });
  await c.runSqliteControl(async (db) => {
    db.prepare('UPDATE records SET value=\'{"status":"diverged"}\' WHERE id=\'diverged\'').run();
  });
  await assert.rejects(
    put(a, 'diverged', first.revision, { status: 'new' }),
    /storage_synchronous_prepare_failed/,
  );
  assert.deepEqual((await get(a, 'diverged')).value, { status: 'original' });
  assert.deepEqual((await get(b, 'diverged')).value, { status: 'original' });

  await put(a, 'after-error', null, { ok: true });
  assert.deepEqual((await get(b, 'after-error')).value, { ok: true });
  assert.deepEqual((await get(c, 'after-error')).value, { ok: true });
});

test('the source waits for every peer commit and reports any commit failure', async (t) => {
  const [a, b] = await group(t);
  await b.synchronousWrites.configure({ role: 'peer' });
  let notifyCommit;
  let releaseCommit;
  const commitReached = new Promise((resolve) => {
    notifyCommit = resolve;
  });
  const commitAllowed = new Promise((resolve) => {
    releaseCommit = resolve;
  });
  const delayed = {
    async prepare() {
      return {
        async commit() {
          notifyCommit();
          await commitAllowed;
          throw new Error('peer_commit_denied');
        },
        async rollback() {},
      };
    },
  };
  await a.synchronousWrites.configure({
    role: 'primary',
    targets: [b.synchronousWrites, delayed],
  });
  let returned = false;
  const mutation = put(a, 'committed-on-one-peer', null, { ok: true }).finally(() => {
    returned = true;
  });
  const failed = assert.rejects(mutation, /storage_synchronous_commit_failed/);
  await commitReached;
  assert.equal(returned, false);
  releaseCommit();
  await failed;
  assert.deepEqual((await get(b, 'committed-on-one-peer')).value, { ok: true });
});

test('closing a peer releases its queue and rolls back any unfinished preparation', async (t) => {
  const [a, b] = await group(t);
  await makePrimary(a, [b]);
  let payload;
  await a.synchronousWrites.configure({
    role: 'primary',
    targets: [
      {
        async prepare(change) {
          payload = change;
          return { async commit() {}, async rollback() {} };
        },
      },
    ],
  });
  await put(a, 'uncommitted-peer', null, { unpublished: true });
  const staged = await b.synchronousWrites.prepare(payload);
  await b.close();
  await assert.rejects(staged.commit(), /storage_closed/);
  const reopened = await openSqliteStorage(
    { dataRoot: dirname(b.databasePath), databasePath: b.databasePath, exclusive: true },
    'reopen',
  );
  try {
    assert.equal(await get(reopened, 'uncommitted-peer'), null);
  } finally {
    await reopened.close();
  }
});

test('an existing durable leader can serve auxiliary history alongside synchronous peers', async (t) => {
  const [a, b] = await group(t);
  const start = { epoch: 'auxiliary-history', sequence: 0 };
  await a.replication.activate({ role: 'primary', start });
  await makePrimary(a, [b]);
  await put(a, 'first', null, { version: 1 });
  assert.deepEqual((await get(b, 'first')).value, { version: 1 });
  assert.equal((await a.replication.read(start)).frames.length, 1);
  assert.equal(await b.replication.state(), null);
  await assert.rejects(
    a.synchronousWrites.configure({ role: 'peer' }),
    /storage_synchronous_durable_replication_conflict/,
  );
  await put(a, 'second', null, { version: 2 });
  assert.deepEqual((await get(b, 'second')).value, { version: 2 });
  assert.equal((await a.replication.read(start)).frames.length, 2);
});

test('one immutable mutation and operation ID reach every peer, with a new ID for the next write', async (t) => {
  const [a, b, c] = await group(t);
  const received = [[], []];
  await makePrimary(a, [b, c]);
  await a.synchronousWrites.configure({
    role: 'primary',
    targets: [b, c].map((peer, index) => ({
      ...peer.synchronousWrites,
      prepare(mutation) {
        received[index].push(mutation);
        return peer.synchronousWrites.prepare(mutation);
      },
    })),
  });
  await put(a, 'first-operation', null, { one: true });
  await put(a, 'second-operation', null, { two: true });

  assert.equal(received[0].length, 2);
  assert.equal(received[1].length, 2);
  for (const index of [0, 1]) {
    assert.equal(received[0][index], received[1][index]);
    assert.match(received[0][index].operationId, /^[0-9a-f-]{36}$/);
    assert.ok(Object.isFrozen(received[0][index]));
    assert.ok(Object.isFrozen(received[0][index].payload.rows));
  }
  assert.notEqual(received[0][0].operationId, received[0][1].operationId);
});

test('readiness probes reject a missing required index without checking business rows', async (t) => {
  const [a, b] = await group(t);
  await makePrimary(a, [b]);
  await b.synchronousWrites.checkHealth();
  await b.runSqliteControl(async (db) => {
    db.exec('DROP INDEX records_inbox_event');
  });
  await assert.rejects(
    b.synchronousWrites.checkHealth(),
    /storage_synchronous_required_index_missing/,
  );
});

test('the durable frame limit does not constrain a synchronous-only mutation', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE example (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  const replication = new SqliteReplication(db, true, 256);
  const value = '0123456789'.repeat(50);
  let sent;
  const topology = {
    role: 'primary',
    targets: [
      {
        async prepare(mutation) {
          sent = mutation;
          return { async commit() {}, async rollback() {} };
        },
      },
    ],
  };
  await replication.capture(
    () => db.prepare('INSERT INTO example VALUES (1,?)').run(value),
    topology,
  );
  assert.equal(sent.payload.rows.length, 1);
  const point = { epoch: 'durable-limit', sequence: 0 };
  replication.activate({ role: 'primary', start: point });
  await assert.rejects(
    replication.capture(
      () => db.prepare('UPDATE example SET value=? WHERE id=1').run(value + '!'),
      topology,
    ),
    /storage_replication_frame_too_large/,
  );
  assert.equal(db.prepare('SELECT value FROM example WHERE id=1').get().value, value);
  assert.equal(replication.read(point).frames.length, 0);
});
