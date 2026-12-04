import assert from 'node:assert/strict';
import {
  access,
  link,
  mkdir,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import { sqliteV1StoragePlugin } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const primary = 'standard-sqlite-1-001';
const replica = 'standard-sqlite-1-002';
const next = 'standard-sqlite-1-003';
const format = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const context = {
  scope: { tenantId: 'tenant', accountId: 'account', agentId: 'agent' },
  principalId: 'account',
  requestId: 'request',
  traceId: 'trace',
};

async function setup(t, wrapCleanup = (capability) => capability, explicitlyConfigured = false) {
  const dataRoot = await testDirectory('storage-file-cleanup-');
  const initialConfig = explicitlyConfigured
    ? { databasePath: join(dataRoot, 'db', 'pa.sqlite') }
    : {};
  const registry = new StorageRegistry();
  const [registration] = sqliteV1StoragePlugin.create();
  registry.registerFormat({ ...registration, cleanup: wrapCleanup(registration.cleanup) });
  async function open() {
    const manager = await StorageManager.open({
      registry,
      dataRoot,
      exclusive: true,
      initial: { ...format, config: initialConfig },
    });
    t.after(() => manager.close());
    return manager;
  }
  const manager = await open();
  const { snapshot } = await manager.executeStorageCommand({
    action: 'create',
    operationId: 'create-replica',
    expectedRevision: 1,
    format,
    config: {},
  });
  const primaryFile = (await manager.getBackend(primary).migration.identify()).location;
  const replicaFile = (await manager.getBackend(replica).migration.identify()).location;
  async function retire() {
    const result = await manager.executeStorageCommand({
      action: 'retire',
      targetId: replica,
      operationId: 'retire-replica',
      expectedRevision: snapshot.configRevision,
    });
    return result.snapshot;
  }
  return { manager, open, retire, primaryFile, replicaFile, revision: snapshot.configRevision };
}

function cleanup(expectedRevision, overrides) {
  return {
    action: 'cleanup',
    targetId: replica,
    operationId: 'cleanup-replica',
    expectedRevision,
    ...overrides,
  };
}

function replicaRow(snapshot) {
  return snapshot.instances.find(({ id }) => id === replica);
}

async function command(manager, action, targetId, operationId) {
  const { snapshot } = await manager.executeStorageCommand({ action: 'list' });
  return manager.executeStorageCommand({
    action,
    targetId,
    operationId,
    expectedRevision: snapshot.configRevision,
  });
}

async function waitForCatchUp(t, manager, targetId) {
  await t.waitFor(
    async () => {
      const { snapshot } = await manager.executeStorageCommand({ action: 'list' });
      assert.equal(snapshot.instances.find(({ id }) => id === targetId)?.progress, 'caught_up');
    },
    { timeout: 6000, interval: 25 },
  );
}

async function switchPrimary(t, manager, open, targetId, operationId) {
  await waitForCatchUp(t, manager, targetId);
  assert.equal(
    (await command(manager, 'requestPrimary', targetId, operationId)).restartRequired,
    true,
  );
  await manager.close();
  const reopened = await open();
  assert.equal(reopened.snapshot().primaryStorageId, targetId);
  assert.equal(reopened.snapshot().publication.state, 'committed');
  return reopened;
}

test('clean only retired managed SQLite files and preserve the primary across restarts', async (t) => {
  const { manager, open, retire, primaryFile, replicaFile, revision } = await setup(t);
  await manager.storage.transaction(context, (tx) =>
    tx.put('cleanup-fixture', { id: 'primary-record', expectedRevision: null, value: 'saved' }),
  );
  await assert.rejects(manager.executeStorageCommand(cleanup(revision)), { code: 'conflict' });
  await assert.rejects(manager.executeStorageCommand(cleanup(revision, { targetId: primary })), {
    code: 'conflict',
  });
  const unrelated = join(dirname(replicaFile), 'manual-backup.sqlite');
  await writeFile(unrelated, 'keep', { mode: 0o600 });
  const retired = await retire();
  assert.deepEqual(replicaRow(retired).actions, ['cleanup']);
  await access(replicaFile);
  await assert.rejects(manager.executeStorageCommand(cleanup(revision)), { code: 'conflict' });
  const command = cleanup(retired.configRevision);
  const { snapshot } = await manager.executeStorageCommand(command);
  assert.deepEqual(replicaRow(snapshot).actions, ['dismissCleaned']);
  assert.equal(replicaRow(snapshot).state, 'retired');
  assert.ok(!JSON.stringify(snapshot).includes(replicaFile));
  await assert.rejects(access(replicaFile), { code: 'ENOENT' });
  await assert.rejects(access(join(dirname(replicaFile), '.pa.sqlite.ownership')), {
    code: 'ENOENT',
  });
  assert.equal(await readFile(unrelated, 'utf8'), 'keep');
  await manager.close();

  const reopened = await open();
  assert.equal(reopened.snapshot().primaryStorageId, primary);
  await access(primaryFile);
  const saved = await reopened.storage.transaction(context, (tx) =>
    tx.get('cleanup-fixture', 'primary-record'),
  );
  assert.equal(saved.value, 'saved');
  const repeated = await reopened.executeStorageCommand(command);
  assert.equal(repeated.snapshot.configRevision, snapshot.configRevision);
  const created = await reopened.executeStorageCommand({
    action: 'create',
    operationId: 'create-replacement',
    expectedRevision: snapshot.configRevision,
    format,
    config: {},
  });
  assert.ok(created.snapshot.instances.some(({ id, state }) => id === next && state === 'ready'));
});

test('clean the original implicit database after it hands off the primary role', async (t) => {
  const { manager, open, primaryFile, replicaFile } = await setup(t);
  const original = await manager.getBackend(primary).migration.identify();
  await manager.storage.transaction(context, (tx) =>
    tx.put('cleanup-fixture', { id: 'original-record', expectedRevision: null, value: 'saved' }),
  );
  await command(manager, 'migrate', replica, 'enroll-new-primary');
  let running = await switchPrimary(t, manager, open, replica, 'promote-replica');
  running = await switchPrimary(t, running, open, primary, 'switch-back');
  running = await switchPrimary(t, running, open, replica, 'promote-replica-again');
  await waitForCatchUp(t, running, primary);

  const neighbor = join(dirname(primaryFile), 'manual-backup.sqlite');
  await writeFile(neighbor, 'preserved', { mode: 0o600 });
  const { snapshot: retired } = await command(running, 'retire', primary, 'retire-original');
  assert.deepEqual(retired.instances.find(({ id }) => id === primary)?.actions, ['cleanup']);
  const proof = (await running.layout.read()).retiredStorages.find(
    ({ id }) => id === primary,
  )?.cleanupProof;
  assert.equal(proof?.formerPrimary, true);
  assert.deepEqual(proof.identity, original);
  await access(primaryFile);

  const request = cleanup(retired.configRevision, {
    targetId: primary,
    operationId: 'cleanup-original',
  });
  const moved = `${primaryFile}.retired`;
  await rename(primaryFile, moved);
  await writeFile(primaryFile, 'replacement', { mode: 0o600 });
  await assert.rejects(running.executeStorageCommand(request), { code: 'unavailable' });
  assert.equal(await readFile(primaryFile, 'utf8'), 'replacement');
  await unlink(primaryFile);
  await rename(moved, primaryFile);

  const { snapshot: cleaned } = await running.executeStorageCommand(request);
  assert.deepEqual(cleaned.instances.find(({ id }) => id === primary)?.actions, ['dismissCleaned']);
  await assert.rejects(access(primaryFile), { code: 'ENOENT' });
  assert.equal(await readFile(neighbor, 'utf8'), 'preserved');
  await running.close();

  const reopened = await open();
  assert.equal(reopened.snapshot().primaryStorageId, replica);
  await access(replicaFile);
  await assert.rejects(access(primaryFile), { code: 'ENOENT' });
  assert.equal(
    (
      await reopened.storage.transaction(context, (tx) =>
        tx.get('cleanup-fixture', 'original-record'),
      )
    )?.value,
    'saved',
  );
  assert.equal(
    (await reopened.executeStorageCommand(request)).snapshot.configRevision,
    cleaned.configRevision,
  );
});

for (const makePrimary of [false, true]) {
  test(
    makePrimary
      ? 'clean the original database after controlled creation makes its copy primary'
      : 'clean the original database after a synchronous online handoff',
    async (t) => {
      const dataRoot = await testDirectory('synchronous-storage-cleanup-');
      const registry = new StorageRegistry();
      registry.registerFormat(sqliteV1StoragePlugin.create()[0]);
      async function open(storageStartupOperationId) {
        const manager = await StorageManager.open({
          registry,
          dataRoot,
          exclusive: true,
          supportsStorageStartup: true,
          storageStartupOperationId,
          initial: { ...format, config: {} },
        });
        t.after(() => manager.close());
        return manager;
      }
      let manager = await open();
      const original = await manager.getBackend(primary).migration.identify();
      await manager.storage.transaction(context, (tx) =>
        tx.put('cleanup-fixture', {
          id: 'original-record',
          expectedRevision: null,
          value: 'saved',
        }),
      );
      const creation = await manager.executeStorageCommand({
        action: 'create',
        operationId: 'create-synchronous-copy',
        expectedRevision: 1,
        format,
        config: {},
        makePrimary,
      });
      assert.equal(creation.storageStartupOperationId, 'create-synchronous-copy');
      await manager.close();
      manager = await open(creation.storageStartupOperationId);
      if (!makePrimary) {
        const { snapshot: before } = await manager.executeStorageCommand({ action: 'list' });
        const switched = await manager.executeStorageCommand({
          action: 'requestPrimary',
          targetId: replica,
          operationId: 'synchronous-handoff',
          expectedRevision: before.configRevision,
          online: true,
        });
        assert.equal(switched.restartRequired, undefined);
      }
      assert.equal(manager.snapshot().primaryStorageId, replica);

      await manager.storage.transaction(context, (tx) =>
        tx.put('cleanup-fixture', {
          id: 'before-retirement',
          expectedRevision: null,
          value: 'both',
        }),
      );
      assert.equal(
        (
          await manager
            .getBackend(primary)
            .storage.transaction(context, (tx) => tx.get('cleanup-fixture', 'before-retirement'))
        )?.value,
        'both',
      );
      const { snapshot: retired } = await command(
        manager,
        'retire',
        primary,
        'retire-synchronous-original',
      );
      const layout = await manager.layout.read();
      assert.deepEqual(layout.synchronousStorageIds, [replica]);
      assert.deepEqual(layout.retiredStorages[0].cleanupProof.identity, original);
      assert.deepEqual(retired.instances.find(({ id }) => id === primary)?.actions, ['cleanup']);
      await access(original.location);
      await manager.storage.transaction(context, (tx) =>
        tx.put('cleanup-fixture', {
          id: 'after-retirement',
          expectedRevision: null,
          value: 'live',
        }),
      );
      await command(manager, 'cleanup', primary, 'clean-synchronous-original');
      await assert.rejects(access(original.location), { code: 'ENOENT' });
      await manager.close();
      manager = await open();
      assert.equal(manager.snapshot().primaryStorageId, replica);
      assert.deepEqual((await manager.layout.read()).synchronousStorageIds, [replica]);
      assert.equal(
        (
          await manager.storage.transaction(context, (tx) =>
            tx.get('cleanup-fixture', 'after-retirement'),
          )
        )?.value,
        'live',
      );
    },
  );
}

test('preserve an explicitly configured original database at the default path', async (t) => {
  const { manager, open, primaryFile } = await setup(t, undefined, true);
  await command(manager, 'migrate', replica, 'enroll-new-primary');
  const running = await switchPrimary(t, manager, open, replica, 'promote-replica');
  await waitForCatchUp(t, running, primary);
  const { snapshot } = await command(running, 'retire', primary, 'retire-explicit-database');
  assert.deepEqual(snapshot.instances.find(({ id }) => id === primary)?.actions, []);
  assert.equal((await running.layout.read()).retiredStorages[0].cleanupProof, undefined);
  await assert.rejects(
    running.executeStorageCommand(cleanup(snapshot.configRevision, { targetId: primary })),
    { code: 'conflict' },
  );
  await access(primaryFile);
});

test('resume the same durable cleanup after an interrupted removal', async (t) => {
  let interrupted = false;
  const { manager, open, retire, replicaFile } = await setup(t, (capability) => ({
    ...capability,
    async remove(config, options, files) {
      if (!interrupted) {
        const directory = dirname(options.expectedIdentity.location);
        const staging = join(directory, `.cleanup-${options.operationId}`);
        await mkdir(staging, { mode: 0o700 });
        await rename(`${replicaFile}-journal`, join(staging, 'pa.sqlite-journal'));
        await unlink(replicaFile);
        interrupted = true;
        throw new Error('Interrupted after deleting the database and moving a sidecar');
      }
      await capability.remove(config, options, files);
    },
  }));
  await writeFile(`${replicaFile}-journal`, 'retired sidecar', { mode: 0o600 });
  const retired = await retire();
  const command = cleanup(retired.configRevision);
  await assert.rejects(manager.executeStorageCommand(command), { code: 'unavailable' });
  assert.equal(interrupted, true);
  await manager.close();

  const reopened = await open();
  const { snapshot } = await reopened.executeStorageCommand({ action: 'list' });
  assert.deepEqual(replicaRow(snapshot).actions, ['cleanup']);
  assert.deepEqual(replicaRow(snapshot).cleanupOperation, {
    operationId: command.operationId,
    expectedRevision: command.expectedRevision,
  });
  await assert.rejects(
    reopened.executeStorageCommand(
      cleanup(snapshot.configRevision, { operationId: 'another-cleanup' }),
    ),
    { code: 'conflict' },
  );
  const completed = await reopened.executeStorageCommand(command);
  assert.deepEqual(replicaRow(completed.snapshot).actions, ['dismissCleaned']);
  assert.equal(replicaRow(completed.snapshot).cleanupOperation, undefined);
  await assert.rejects(access(replicaFile), { code: 'ENOENT' });
  await assert.rejects(access(join(dirname(replicaFile), `.cleanup-${command.operationId}`)), {
    code: 'ENOENT',
  });
});

test('leave replaced files, unsafe aliases, and sidecars that appeared after retirement intact', async (t) => {
  const { manager, retire, replicaFile } = await setup(t);
  const retired = await retire();
  const command = cleanup(retired.configRevision);
  const backup = `${replicaFile}.backup`;
  await rename(replicaFile, backup);
  await writeFile(replicaFile, 'replacement', { mode: 0o600 });
  await assert.rejects(manager.executeStorageCommand(command), { code: 'unavailable' });
  assert.equal(await readFile(replicaFile, 'utf8'), 'replacement');
  await unlink(replicaFile);

  if (process.platform !== 'win32') {
    await symlink(backup, replicaFile);
    await assert.rejects(manager.executeStorageCommand(command), { code: 'unavailable' });
    await access(replicaFile);
    await unlink(replicaFile);
  }
  await link(backup, replicaFile);
  await assert.rejects(manager.executeStorageCommand(command), { code: 'unavailable' });
  await access(replicaFile);
  await unlink(replicaFile);
  await rename(backup, replicaFile);

  const unexpected = `${replicaFile}-journal`;
  await writeFile(unexpected, 'new sidecar', { mode: 0o600 });
  await assert.rejects(manager.executeStorageCommand(command), { code: 'conflict' });
  const { snapshot } = await manager.executeStorageCommand({ action: 'list' });
  assert.deepEqual(replicaRow(snapshot).actions, []);
  assert.equal(snapshot.configRevision, retired.configRevision);
  assert.equal(await readFile(unexpected, 'utf8'), 'new sidecar');
  await access(replicaFile);
});

test('protect a retired database referenced by an active custom configuration', async (t) => {
  const { manager, retire, replicaFile } = await setup(t);
  const retired = await retire();
  await manager.layout.compareAndSwap(retired.configRevision, async (layout) => ({
    ...layout,
    activeStorages: [
      ...layout.activeStorages,
      {
        ...format,
        id: next,
        formatComment: 'Configured database',
        config: { databasePath: replicaFile },
      },
    ],
  }));
  const { snapshot } = await manager.executeStorageCommand({ action: 'list' });
  assert.deepEqual(replicaRow(snapshot).actions, []);
  await assert.rejects(manager.executeStorageCommand(cleanup(snapshot.configRevision)), {
    code: 'conflict',
  });
  await access(replicaFile);
});

test('protect a managed ownership receipt changed after cleanup is queued', async (t) => {
  let tamper = true;
  const { manager, retire, replicaFile } = await setup(t, (capability) => ({
    ...capability,
    async remove(config, options, files) {
      if (tamper) {
        tamper = false;
        await writeFile(join(dirname(replicaFile), '.pa.sqlite.ownership'), 'foreign receipt');
      }
      await capability.remove(config, options, files);
    },
  }));
  const marker = join(dirname(replicaFile), '.pa.sqlite.ownership');
  const original = await readFile(marker);
  const retired = await retire();
  const request = cleanup(retired.configRevision);
  await assert.rejects(manager.executeStorageCommand(request), { code: 'unavailable' });
  assert.equal(await readFile(marker, 'utf8'), 'foreign receipt');
  await access(replicaFile);
  await writeFile(marker, original);
  await manager.executeStorageCommand(request);
  await assert.rejects(access(replicaFile), { code: 'ENOENT' });
  await assert.rejects(access(marker), { code: 'ENOENT' });
});
