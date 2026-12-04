import assert from 'node:assert/strict';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { identifyPrivateFile } from '../../packages/fs/dist/index.js';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import { sqliteV1StoragePlugin } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { allocateManagedSqliteFile } from '../../plugins/storage/sqlite/tests/legacy/dist/managed.js';
import { testDirectory } from '../support/test-directory.mjs';

const instanceId = 'standard-sqlite-1-002';
const format = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const create = {
  action: 'create',
  operationId: 'create-replica',
  expectedRevision: 1,
  format,
  config: {},
};

async function setup(t, interrupt) {
  const dataRoot = await testDirectory('managed-sqlite-provision-');
  const [registration] = sqliteV1StoragePlugin.create();
  const registry = new StorageRegistry();
  let first = true;
  registry.registerFormat({
    ...registration,
    async provisionManaged(config, options) {
      if (!first) return registration.provisionManaged(config, options);
      first = false;
      assert.equal(options.managedOperationId, create.operationId);
      await interrupt(config, options);
      throw new Error('Fixture interrupted managed provisioning');
    },
  });
  async function open() {
    const manager = await StorageManager.open({
      registry,
      dataRoot,
      initial: { ...format, config: {} },
      exclusive: true,
    });
    t.after(() => manager.close());
    return manager;
  }
  const manager = await open();
  await assert.rejects(manager.executeStorageCommand(create), { code: 'unavailable' });
  assert.equal((await manager.layout.read()).managedInstances[instanceId].ready, false);
  await manager.close();
  return { open, database: join(dataRoot, 'db', 'instances', instanceId, 'pa.sqlite') };
}

for (const marked of [false, true]) {
  test(`leave a foreign SQLite database at a ${marked ? 'marked' : 'reserved'} instance path unchanged`, async (t) => {
    const { open, database } = await setup(t, async (config, options) => {
      if (marked) await allocateManagedSqliteFile(config, options);
    });
    await mkdir(dirname(database), { mode: 0o700, recursive: true });
    if (marked) await rename(database, `${database}.original`);
    await writeFile(database, '', { mode: 0o600, flag: 'wx' });
    const foreign = new DatabaseSync(database);
    try {
      foreign.exec(
        "PRAGMA user_version = 7; CREATE TABLE foreign_data (value TEXT); INSERT INTO foreign_data VALUES ('keep');",
      );
    } finally {
      foreign.close();
    }
    const original = await readFile(database);

    const manager = await open();
    assert.equal(manager.getBackend(instanceId), undefined);
    await assert.rejects(manager.executeStorageCommand(create), { code: 'unavailable' });
    const reservation = (await manager.layout.read()).managedInstances[instanceId];
    assert.deepEqual(reservation, { operationId: create.operationId, ready: false });
    assert.deepEqual(await readFile(database), original);
    const { snapshot } = await manager.executeStorageCommand({ action: 'list' });
    const { snapshot: retired } = await manager.executeStorageCommand({
      action: 'retire',
      targetId: instanceId,
      operationId: 'retire-replica',
      expectedRevision: snapshot.configRevision,
    });
    assert.deepEqual(retired.instances.find(({ id }) => id === instanceId).actions, []);
    assert.equal((await manager.layout.read()).retiredStorages[0].cleanupProof, undefined);
    await assert.rejects(
      manager.executeStorageCommand({
        action: 'cleanup',
        targetId: instanceId,
        operationId: 'cleanup-replica',
        expectedRevision: retired.configRevision,
      }),
      { code: 'conflict' },
    );
    assert.deepEqual(await readFile(database), original);
    const readOnly = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(readOnly.prepare('PRAGMA user_version').get().user_version, 7);
      assert.equal(readOnly.prepare('SELECT value FROM foreign_data').get().value, 'keep');
    } finally {
      readOnly.close();
    }
  });
}

test('finish initialization of the same marked allocation after restart', async (t) => {
  const { open, database } = await setup(t, allocateManagedSqliteFile);
  assert.equal((await stat(database)).size, 0);
  const expected = await identifyPrivateFile(database);
  const manager = await open();
  assert.ok(manager.getBackend(instanceId));
  assert.ok((await stat(database)).size > 0);
  assert.deepEqual((await manager.layout.read()).managedInstances[instanceId], {
    operationId: create.operationId,
    ready: true,
    identity: expected,
  });
  const replay = await manager.executeStorageCommand(create);
  assert.equal(replay.snapshot.instances.find(({ id }) => id === instanceId).state, 'ready');
});
