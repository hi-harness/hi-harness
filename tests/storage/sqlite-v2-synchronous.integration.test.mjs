import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToRuntime } from 'node:timers/promises';
import { test } from 'node:test';
import {
  sqliteLegacyWritesProtocol,
  sqliteSplitWritesProtocol,
} from '../../packages/sqlite-replication/dist/index.js';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import { sqliteStoragePlugin } from '../../plugins/storage/sqlite/dist/index.js';
import {
  openSqliteStorage,
  sqliteV1StoragePlugin,
} from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { runFile } from '../../plugins/storage/sqlite/dist/v2/file-execution.js';
import { openSqliteV2Layout } from '../../plugins/storage/sqlite/dist/v2/layout.js';
import { createSqliteV2Storage } from '../../plugins/storage/sqlite/dist/v2/storage.js';
import { SqliteV2SynchronousStorage } from '../../plugins/storage/sqlite/dist/v2/synchronous.js';
import { testDirectory } from '../support/test-directory.mjs';

const v1 = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const v2 = { ...v1, formatVersion: 2 };
const legacy = 'standard-sqlite-1-001';
const first = 'standard-sqlite-2-001';
const second = 'standard-sqlite-2-002';
const scope = { tenantId: 'tenant', accountId: 'account', agentId: 'default' };
const context = { scope, principalId: 'account' };

function put(storage, id, value, selected = context) {
  return storage.transaction(selected, (tx) =>
    tx.put('conversation-control', { id, value, expectedRevision: null }, 'conversations'),
  );
}

function get(storage, id, selected = context) {
  return storage.transaction(selected, (tx) => tx.get('conversation-control', id, 'conversations'));
}

async function command(manager, options) {
  const { snapshot } = await manager.executeStorageCommand({ action: 'list' });
  return manager.executeStorageCommand({ ...options, expectedRevision: snapshot.configRevision });
}

async function managedTest(t, wrapV2Cleanup) {
  const dataRoot = await testDirectory('sqlite-v2-synchronous-managed-');
  const registry = new StorageRegistry();
  for (const format of [...sqliteV1StoragePlugin.create(), ...sqliteStoragePlugin.create()]) {
    registry.registerFormat(
      format.formatVersion === 2 && wrapV2Cleanup
        ? { ...format, cleanup: wrapV2Cleanup(format.cleanup) }
        : format,
    );
  }
  async function open(storageStartupOperationId) {
    const manager = await StorageManager.open({
      dataRoot,
      registry,
      exclusive: true,
      supportsStorageStartup: true,
      initial: { ...v1, config: {} },
      storageStartupOperationId,
    });
    t.after(() => manager.close());
    return manager;
  }
  async function create(manager, operationId, makePrimary) {
    const result = await command(manager, {
      action: 'create',
      operationId,
      format: v2,
      makePrimary,
      verifyData: true,
      config: {},
    });
    assert.equal(result.storageStartupOperationId, operationId);
    await manager.close();
    return open(operationId);
  }
  const previous = await open();
  await put(previous.storage, 'in-v1', { from: 'v1' });
  return { create, open, dataRoot, manager: await create(previous, 'upgrade-v2', true) };
}

test('an exact v2 copy can make either instance primary and synchronously mirror new assistants', async (t) => {
  const { create, open, manager } = await managedTest(t);
  await put(manager.storage, 'in-v2', { from: first });
  let both = await create(manager, 'copy-v2', false);
  assert.equal(both.snapshot().primaryStorageId, first);
  assert.deepEqual((await both.layout.read()).synchronousStorageIds, [legacy, first, second]);
  for (const id of [first, second]) {
    const { storage } = both.getBackend(id);
    assert.deepEqual((await get(storage, 'in-v1')).value, { from: 'v1' });
    assert.deepEqual((await get(storage, 'in-v2')).value, { from: first });
  }

  await command(both, {
    action: 'requestPrimary',
    targetId: second,
    online: true,
    operationId: 'switch-online',
  });
  assert.equal(both.snapshot().primaryStorageId, second);
  const otherScope = { ...scope, agentId: 'mirrored-agent' };
  await both.storage.accountTransaction(context, (tx) =>
    tx.put(
      'agent_directory_v1',
      {
        id: 'directory',
        expectedRevision: null,
        value: { agents: [{ accountId: scope.accountId, agentId: otherScope.agentId }] },
      },
      'shared',
    ),
  );
  await put(both.storage, 'from-new-primary', { from: second }, { ...context, scope: otherScope });
  for (const id of [first, second])
    assert.deepEqual(
      (
        await get(both.getBackend(id).storage, 'from-new-primary', {
          ...context,
          scope: otherScope,
        })
      ).value,
      { from: second },
    );

  const restart = await command(both, {
    action: 'requestPrimary',
    targetId: first,
    operationId: 'switch-with-restart',
  });
  assert.equal(restart.restartRequired, true);
  await both.close();
  both = await open();
  assert.equal(both.snapshot().primaryStorageId, first);
  await put(both.storage, 'after-restart', { from: first });
  assert.deepEqual((await get(both.getBackend(second).storage, 'after-restart')).value, {
    from: first,
  });
  const identity = await both.getBackend(second).migration.identify();
  const unpublished = join(
    identity.location,
    '..',
    '..',
    'layout-00000000-0000-4000-8000-000000000000',
  );
  await mkdir(unpublished, { mode: 0o700 });
  const leftover = join(unpublished, 'shared.sqlite');
  await writeFile(leftover, 'preserved', { mode: 0o600 });
  await command(both, { action: 'retire', targetId: second, operationId: 'retire-v2' });
  await command(both, { action: 'cleanup', targetId: second, operationId: 'clean-v2' });
  await assert.rejects(stat(identity.location), { code: 'ENOENT' });
  assert.equal(await readFile(leftover, 'utf8'), 'preserved');
  for (const name of await readdir(join(identity.location, '..'))) {
    assert.doesNotMatch(name, /\.sqlite(?:$|-)/);
  }
  await put(both.storage, 'after-retirement', { from: first });
});

test('a delayed manual retirement stays in the write set and cleans up while Runtime is running', async (t) => {
  const { create, manager } = await managedTest(t);
  const running = await create(manager, 'copy-for-retirement', false);
  const identity = await running.getBackend(second).migration.identify();
  const writeWindow = 24 * 60 * 60 * 1000;
  const cleanupWindow = 72 * 60 * 60 * 1000;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const list = async () => (await running.executeStorageCommand({ action: 'list' })).snapshot;
  const before = await list();
  const request = {
    action: 'retire',
    targetId: second,
    operationId: 'delay-retirement',
    expectedRevision: before.configRevision,
    delayed: true,
  };
  const { snapshot } = await running.executeStorageCommand(request);
  const row = ({ instances }) => instances.find(({ id }) => id === second);
  assert.deepEqual(row(snapshot).lifecycle, {
    state: 'scheduled',
    writing: true,
    retireAt: now + writeWindow,
    cleanupAt: now + writeWindow + cleanupWindow,
  });
  await put(running.storage, 'during-retirement-window', true);
  assert.equal(
    (await get(running.getBackend(second).storage, 'during-retirement-window')).value,
    true,
  );
  assert.equal(
    (await running.executeStorageCommand(request)).snapshot.configRevision,
    snapshot.configRevision,
  );
  await assert.rejects(
    command(running, { action: 'retire', targetId: second, operationId: 'retire-too-soon' }),
  );

  now += writeWindow;
  t.mock.timers.tick(writeWindow);
  assert.deepEqual(row(await list()).lifecycle, {
    state: 'retained',
    cleanupAt: now + cleanupWindow,
  });
  assert.equal(running.getBackend(second), undefined);
  await stat(identity.location);
  await put(running.storage, 'after-retirement', true);

  now += cleanupWindow;
  t.mock.timers.tick(cleanupWindow);
  assert.deepEqual(row(await list()).lifecycle, { state: 'cleaned' });
  await assert.rejects(stat(identity.location), { code: 'ENOENT' });
});

test('legacy replay uses the external source mapping and stages all selected domains together', async (t) => {
  const root = await testDirectory('sqlite-v1-legacy-route-sync-');
  const split = await openSqliteV2Layout(join(root, 'split'), 'create');
  const extensionCollection = 'external-legacy-fixture';
  const routing = {
    legacyCollectionDomains: {
      [extensionCollection]: 'memory',
      'conversation-control': 'conversations',
    },
  };
  const legacy = await openSqliteStorage(
    { dataRoot: root, databasePath: join(root, 'legacy.sqlite'), exclusive: true },
    'create-or-adopt',
    undefined,
    routing,
  );
  t.after(() => Promise.all([split.close(), legacy.close()]));

  const peer = new SqliteV2SynchronousStorage(split, true);
  const registration = { ...legacy.synchronousWrites };
  assert.equal(registration.protocol, sqliteLegacyWritesProtocol);
  assert.equal(peer.writes.protocol, sqliteSplitWritesProtocol);
  assert.equal(peer.writes.acceptsWritesFrom(registration), true);
  await peer.writes.configure({ role: 'peer' });

  await registration.configure({ role: 'primary', targets: [peer.writes] });
  const capture = (operation) => legacy.runSqlite(operation);
  function insert(db, collection, id) {
    db.prepare('INSERT INTO records VALUES (?,?,?,?,?,1,?)').run(
      scope.tenantId,
      scope.accountId,
      scope.agentId,
      collection,
      id,
      JSON.stringify({ id }),
    );
  }

  await legacy.transaction(context, (tx) => {
    tx.put(
      extensionCollection,
      {
        id: 'extension',
        value: { id: 'extension' },
        expectedRevision: null,
      },
      'memory',
    );
    tx.put(
      'conversation-control',
      {
        id: 'conversation',
        value: { id: 'conversation' },
        expectedRevision: null,
      },
      'conversations',
    );
  });
  await capture((db) => {
    db.prepare(
      'INSERT INTO memory_recent_jsonl_imports(id,tenant,account,agent,import_key_hash) VALUES (?,?,?,?,?)',
    ).run('fixture', scope.tenantId, scope.accountId, scope.agentId, 'hash');
    db.prepare(
      "INSERT INTO memory_recent_jsonl_chunks (row_id,import_id,tenant,account,agent,line,part,body,role,indexed_at) VALUES (42,?,?,?,?,1,0,'fixture','user',1)",
    ).run('fixture', scope.tenantId, scope.accountId, scope.agentId);
    db.prepare('INSERT INTO memory_recent_jsonl_fts(rowid,search_text) VALUES (42,?)').run(
      'initial',
    );
  });
  const agent = split.getAgent(scope);
  assert.ok(agent);
  const memory = agent.files.memory.database;
  const conversations = agent.files.conversations.database;
  const count = (db, table, id) =>
    db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE id=?').get(id).n;
  assert.equal(count(memory, 'memory_records', 'extension'), 1);
  assert.equal(count(conversations, 'conversation_records', 'conversation'), 1);
  const search = (token) =>
    memory
      .prepare('SELECT rowid FROM memory_recent_jsonl_fts WHERE search_text MATCH ?')
      .get(token);
  const localRow = search('initial').rowid;
  assert.notEqual(localRow, 42);

  await capture((db) => {
    db.prepare('DELETE FROM records WHERE collection=? AND id=?').run(
      extensionCollection,
      'extension',
    );
    db.prepare('UPDATE records SET revision=2 WHERE id=?').run('conversation');
    db.prepare('UPDATE memory_recent_jsonl_fts SET search_text=? WHERE rowid=42').run('renamed');
  });
  assert.equal(count(memory, 'memory_records', 'extension'), 0);
  assert.equal(search('initial'), undefined);
  assert.equal(search('renamed').rowid, localRow);
  const revision = () =>
    conversations
      .prepare('SELECT revision FROM conversation_records WHERE id=?')
      .get('conversation').revision;
  assert.equal(revision(), 2);

  await assert.rejects(
    capture((db) => {
      db.prepare('UPDATE records SET revision=3 WHERE id=?').run('conversation');
      insert(db, 'unmapped-legacy-fixture', 'unknown');
    }),
    /storage_synchronous_prepare_failed/,
  );
  assert.equal(revision(), 2);
  assert.equal(
    await legacy.runSqliteControl(
      (db) => db.prepare('SELECT revision FROM records WHERE id=?').get('conversation').revision,
    ),
    2,
  );

  // A distinct adapter object advertises the legacy protocol and receives split writes.
  await registration.configure({ role: 'peer' });
  await peer.writes.configure({ role: 'primary', targets: [registration] });
  await peer.execution.write(agent.files.memory, async () => {
    memory
      .prepare('INSERT INTO memory_records VALUES (?,?,?,?,?,1,?)')
      .run(
        scope.tenantId,
        scope.accountId,
        scope.agentId,
        extensionCollection,
        'from-v2',
        '"mirrored"',
      );
  });
  assert.equal(
    await legacy.runSqliteControl(
      (db) => db.prepare('SELECT value FROM records WHERE id=?').get('from-v2').value,
    ),
    '"mirrored"',
  );
});

test('custom retirement and retention periods survive a Runtime restart', async (t) => {
  const { create, open, manager } = await managedTest(t);
  const running = await create(manager, 'copy-for-custom-retirement', false);
  const { location } = await running.getBackend(second).migration.identify();
  const hour = 60 * 60 * 1000;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const request = {
    action: 'retire',
    targetId: second,
    operationId: 'custom-retirement',
    expectedRevision: (await running.layout.read()).configRevision,
    schedule: { delayHours: 2, retainHours: 5 },
  };
  await running.executeStorageCommand(request);
  await running.close();
  const restarted = await open();
  const list = async () => (await restarted.executeStorageCommand({ action: 'list' })).snapshot;
  const row = ({ instances }) => instances.find(({ id }) => id === second);
  assert.deepEqual(row(await list()).lifecycle, {
    state: 'scheduled',
    writing: true,
    retireAt: now + 2 * hour,
    cleanupAt: now + 7 * hour,
  });
  await assert.rejects(
    restarted.executeStorageCommand({ ...request, schedule: { delayHours: 2, retainHours: 6 } }),
    /conflict/i,
  );

  now += 2 * hour;
  t.mock.timers.tick(2 * hour);
  assert.deepEqual(row(await list()).lifecycle, {
    state: 'retained',
    cleanupAt: now + 5 * hour,
  });
  assert.equal(restarted.getBackend(second), undefined);
  await stat(location);

  now += 5 * hour;
  t.mock.timers.tick(5 * hour);
  assert.deepEqual(row(await list()).lifecycle, { state: 'cleaned' });
  await assert.rejects(stat(location), { code: 'ENOENT' });
});

test('an immediate retirement cleans only the selected instance before returning', async (t) => {
  const { create, manager } = await managedTest(t);
  const both = await create(manager, 'copy-for-immediate-cleanup', false);
  const source = await both.getBackend(first).migration.identify();
  const target = await both.getBackend(second).migration.identify();

  const { snapshot } = await command(both, {
    action: 'retire',
    targetId: second,
    operationId: 'retire-and-clean-now',
    schedule: { delayHours: 0, retainHours: 0 },
  });

  assert.equal(snapshot.primaryStorageId, first);
  assert.deepEqual(snapshot.instances.find(({ id }) => id === second)?.lifecycle, {
    state: 'cleaned',
  });
  assert.equal(both.getBackend(second), undefined);
  await assert.rejects(stat(target.location), { code: 'ENOENT' });
  await stat(source.location);
});

test('v2 mirrors shared FTS row numbers from multiple files to distinct v1 rows', async (t) => {
  const root = await testDirectory('sqlite-v2-mirror-fts-');
  const split = await openSqliteV2Layout(join(root, 'split'), 'create');
  const original = await openSqliteStorage({
    dataRoot: root,
    databasePath: join(root, 'legacy.sqlite'),
    exclusive: true,
  });
  t.after(() => Promise.all([split.close(), original.close()]));
  const primary = new SqliteV2SynchronousStorage(split, true);
  await original.synchronousWrites.configure({ role: 'peer' });
  await primary.writes.configure({ role: 'primary', targets: [original.synchronousWrites] });

  async function provision(agentId) {
    const { files } = await primary.ensureAgent({ ...scope, agentId });
    const { memory } = files;
    await primary.execution.write(memory, async () => {
      const db = memory.database;
      db.prepare(
        'INSERT INTO memory_recent_jsonl_imports(id,tenant,account,agent,import_key_hash) VALUES (?,?,?,?,?)',
      ).run(agentId, scope.tenantId, scope.accountId, agentId, 'hash');
      db.prepare(
        "INSERT INTO memory_recent_jsonl_chunks (row_id,import_id,tenant,account,agent,line,part,body,role,indexed_at) VALUES (42,?,?,?,?,1,0,'body','user',1)",
      ).run(agentId, scope.tenantId, scope.accountId, agentId);
      db.prepare('INSERT INTO memory_recent_jsonl_fts(rowid,search_text) VALUES (42,?)').run(
        agentId,
      );
    });
    return memory;
  }
  const [firstFile, secondFile] = await Promise.all([provision('alpha'), provision('bravo')]);
  function legacyMatches(token) {
    return original.runSqliteControl((db) =>
      db
        .prepare(
          'SELECT agent, row_id FROM memory_recent_jsonl_fts f JOIN memory_recent_jsonl_chunks c ON c.row_id=f.rowid WHERE f.search_text MATCH ?',
        )
        .all(token)
        .map(({ agent, row_id }) => ({ agent, rowId: row_id })),
    );
  }
  const [alpha] = await legacyMatches('alpha');
  const [bravo] = await legacyMatches('bravo');
  assert.equal(alpha.agent, 'alpha');
  assert.equal(bravo.agent, 'bravo');
  assert.notEqual(alpha.rowId, bravo.rowId);
  await primary.execution.write(firstFile, async () => {
    firstFile.database.exec(
      "UPDATE memory_recent_jsonl_fts SET search_text='renamed' WHERE rowid=42",
    );
  });
  assert.deepEqual(await legacyMatches('alpha'), []);
  assert.deepEqual(await legacyMatches('renamed'), [alpha]);
  await primary.execution.write(secondFile, async () => {
    secondFile.database.exec('DELETE FROM memory_recent_jsonl_chunks WHERE row_id=42');
  });
  assert.deepEqual(await legacyMatches('bravo'), []);
  assert.deepEqual(await legacyMatches('renamed'), [alpha]);
});

test('v2 cleanup resumes from its retirement inventory and releases it after success', async (t) => {
  let interrupted = false;
  const { create, open, manager } = await managedTest(t, (cleanup) => ({
    ...cleanup,
    async remove(config, context, files) {
      if (!interrupted) {
        interrupted = true;
        await unlink(context.expectedIdentity.location);
        throw new Error('Interrupted after deleting an inventoried file');
      }
      await cleanup.remove(config, context, files);
    },
  }));
  await put(manager.storage, 'before-copy', { ok: true });
  const both = await create(manager, 'copy-before-cleanup', false);
  const identity = await both.getBackend(second).migration.identify();
  await command(both, { action: 'retire', targetId: second, operationId: 'retire-copy' });
  const retired = await both.layout.read();
  const proof = retired.retiredStorages.find(({ id }) => id === second).cleanupProof;
  assert.ok(proof.files.length > 5);
  const cleanup = {
    action: 'cleanup',
    targetId: second,
    operationId: 'remove-copy',
    expectedRevision: retired.configRevision,
  };

  const unexpected = identity.location + '-journal';
  await writeFile(unexpected, 'unlisted after retirement', { mode: 0o600 });
  await assert.rejects(both.executeStorageCommand(cleanup));
  assert.equal(await readFile(unexpected, 'utf8'), 'unlisted after retirement');
  await unlink(unexpected);

  const displaced = identity.location + '.displaced';
  await rename(identity.location, displaced);
  await writeFile(identity.location, 'replaced after retirement', { mode: 0o600 });
  await assert.rejects(both.executeStorageCommand(cleanup));
  assert.equal(await readFile(identity.location, 'utf8'), 'replaced after retirement');
  await unlink(identity.location);
  await rename(displaced, identity.location);

  await assert.rejects(both.executeStorageCommand(cleanup), { code: 'unavailable' });
  assert.equal(interrupted, true);
  assert.deepEqual((await both.layout.read()).cleanupOperations.at(-1), {
    targetId: second,
    operationId: cleanup.operationId,
    expectedRevision: cleanup.expectedRevision,
    state: 'pending',
    inventory: 'retirement',
  });
  await both.close();

  const reopened = await open();
  await reopened.executeStorageCommand(cleanup);
  await assert.rejects(stat(identity.location), { code: 'ENOENT' });
  const completed = await reopened.layout.read();
  assert.deepEqual(
    completed.retiredStorages.find(({ id }) => id === second).cleanupProof.identity,
    identity,
  );
  assert.equal(
    completed.retiredStorages.find(({ id }) => id === second).cleanupProof.files,
    undefined,
  );
  assert.equal(completed.cleanupOperations.at(-1).state, 'done');
  await reopened.executeStorageCommand(cleanup);
  assert.deepEqual(await reopened.layout.read(), completed);
});

test('scoped synchronous prepares preserve FTS, binary values and rollback with an unavailable peer', async (t) => {
  const root = await testDirectory('sqlite-v2-synchronous-files-');
  const source = await openSqliteV2Layout(join(root, 'source'), 'create');
  const other = await openSqliteV2Layout(join(root, 'other'), 'create');
  const unavailable = await openSqliteV2Layout(join(root, 'unavailable'), 'create');
  t.after(() => Promise.all([source, other, unavailable].map((layout) => layout.close())));
  const primary = new SqliteV2SynchronousStorage(source, true);
  const peer = new SqliteV2SynchronousStorage(other, true);
  const broken = new SqliteV2SynchronousStorage(unavailable, true);
  await peer.writes.configure({ role: 'peer' });
  await broken.writes.configure({ role: 'peer' });
  await primary.writes.configure({ role: 'primary', targets: [peer.writes, broken.writes] });
  const { files } = await primary.ensureAgent(scope);
  const peerCore = other.getAgent(scope).files.core;
  const insertOutputScope = (file) =>
    file.database
      .prepare('INSERT INTO output_index_scopes VALUES (?,?,?)')
      .run(scope.tenantId, scope.accountId, scope.agentId);
  insertOutputScope(peerCore);
  await primary.execution.write(files.core, async () => insertOutputScope(files.core));
  for (const layout of [source, other, unavailable]) {
    const core = layout.getAgent(scope).files.core.database;
    assert.equal(core.prepare('SELECT count(*) AS count FROM output_index_scopes').get().count, 1);
  }

  const insertRecord = (file, value) =>
    file.database
      .prepare(
        'INSERT INTO pa_core_records (tenant,account,agent,collection,id,revision,value) VALUES (?,?,?,?,?,?,?)',
      )
      .run(scope.tenantId, scope.accountId, scope.agentId, 'extension', 'different', 1, value);
  insertRecord(peerCore, JSON.stringify('existing'));
  await assert.rejects(
    primary.execution.write(files.core, async () =>
      insertRecord(files.core, JSON.stringify('incoming')),
    ),
    /storage_synchronous_prepare_failed/,
  );
  for (const [layout, expected] of [
    [source, undefined],
    [other, 'existing'],
    [unavailable, undefined],
  ]) {
    const core = layout.getAgent(scope).files.core.database;
    const row = core
      .prepare("SELECT json_extract(value, '$') AS value FROM pa_core_records WHERE id='different'")
      .get();
    assert.equal(row?.value, expected);
  }

  const sourceMemory = files.memory;
  const peerMemory = other.getAgent(scope).files.memory;
  let release;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const blocker = runFile(peerMemory, () => wait);
  let acknowledged = false;
  const insert = primary.execution
    .write(sourceMemory, async () => {
      sourceMemory.database.exec(
        "INSERT INTO memory_recent_jsonl_imports(id,tenant,account,agent,import_key_hash) VALUES ('import','tenant','account','default','hash');" +
          "INSERT INTO memory_recent_jsonl_chunks (row_id,import_id,tenant,account,agent,line,part,body,role,indexed_at) VALUES (302,'import','tenant','account','default',1,0,'body','user',1);" +
          "INSERT INTO memory_recent_jsonl_fts(rowid,search_text) VALUES (302,'synchronous token');",
      );
    })
    .then(() => {
      acknowledged = true;
    });
  try {
    await yieldToRuntime();
    assert.equal(acknowledged, false);
  } finally {
    release();
  }
  await blocker;
  await insert;
  for (const layout of [source, other, unavailable]) {
    const database = layout.getAgent(scope).files.memory.database;
    assert.equal(
      database
        .prepare("SELECT rowid FROM memory_recent_jsonl_fts WHERE search_text MATCH 'token'")
        .get().rowid,
      302,
    );
  }
  await primary.execution.write(files.stats, async () => {
    files.stats.database
      .prepare('INSERT INTO prompt_captures VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(
        'tenant',
        'account',
        'default',
        'account',
        'capture',
        'run',
        '2000-01-01',
        'manual',
        '[]',
        Buffer.from([0, 127, 255]),
      );
  });
  assert.deepEqual(
    Buffer.from(
      other
        .getAgent(scope)
        .files.stats.database.prepare('SELECT body FROM prompt_captures WHERE id=?')
        .get('capture').body,
    ),
    Buffer.from([0, 127, 255]),
  );

  broken.stop();
  await assert.rejects(
    primary.execution.write(sourceMemory, async () => {
      sourceMemory.database.exec('DELETE FROM memory_recent_jsonl_fts WHERE rowid=302');
    }),
    /storage_synchronous_prepare_failed/,
  );
  assert.equal(
    sourceMemory.database.prepare('SELECT count(*) AS n FROM memory_recent_jsonl_fts').get().n,
    1,
  );
  assert.equal(
    peerMemory.database.prepare('SELECT count(*) AS n FROM memory_recent_jsonl_fts').get().n,
    1,
  );
});

test('retry a PA directory write after promoting a peer with only its reserved files', async (t) => {
  const root = await testDirectory('sqlite-v2-pa-after-promotion-');
  async function instance(name) {
    const layout = await openSqliteV2Layout(join(root, name), 'create');
    const sync = new SqliteV2SynchronousStorage(layout, true);
    const { storage } = createSqliteV2Storage(layout, {
      execution: sync.execution,
      ensureAgent: sync.ensureAgent.bind(sync),
      beforeClose: async () => sync.stop(),
    });
    t.after(() => storage.close());
    return { layout, sync, storage };
  }

  const a = await instance('primary');
  const b = await instance('peer');
  const c = await instance('unavailable');
  await b.sync.writes.configure({ role: 'peer' });
  await c.sync.writes.configure({ role: 'peer' });
  await a.sync.writes.configure({ role: 'primary', targets: [b.sync.writes, c.sync.writes] });
  c.sync.stop();

  const reserved = { ...scope, agentId: 'reserved-on-peer' };
  const create = (storage) =>
    storage.accountTransaction(context, (tx) =>
      tx.put(
        'agent_directory_v1',
        {
          id: 'directory',
          expectedRevision: null,
          value: { agents: [{ accountId: scope.accountId, agentId: reserved.agentId }] },
        },
        'shared',
      ),
    );
  await assert.rejects(create(a.storage), /storage_closed/);
  await runFile(b.layout.shared, () => {});
  assert.ok(b.layout.getAgent(reserved));
  assert.equal(a.layout.getAgent(reserved), undefined);
  assert.equal(
    await b.storage.accountTransaction(context, (tx) =>
      tx.get('agent_directory_v1', 'directory', 'shared'),
    ),
    null,
  );

  await a.sync.writes.configure({ role: 'peer' });
  await b.sync.writes.configure({ role: 'primary', targets: [a.sync.writes] });
  await create(b.storage);
  assert.ok(a.layout.getAgent(reserved));
  const agentContext = { ...context, scope: reserved };
  await put(b.storage, 'after-retrying-a-reservation', { ok: true }, agentContext);
  assert.deepEqual((await get(a.storage, 'after-retrying-a-reservation', agentContext)).value, {
    ok: true,
  });
});
