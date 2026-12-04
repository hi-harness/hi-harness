import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import { MissingStorageDataError } from '../../packages/storage/dist/backend.js';
import { sqliteStoragePlugin } from '../../plugins/storage/sqlite/dist/index.js';
import { sqliteV1StoragePlugin } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const format = {
  type: 'standard',
  format: 'test',
  formatVersion: 1,
  formatComment: 'v1: Test storage',
  configSchema: {
    definition: { type: 'object', properties: { path: { type: 'string' } } },
    parse(value) {
      if (typeof value.path !== 'string') throw new Error('A path is required');
      return value;
    },
  },
};
const first = 'standard-test-1-001';
const second = 'standard-test-1-002';
const fingerprint = { schemaVersion: 1, datasets: [], sha256: 'a'.repeat(64) };

async function controlledCreation(t, { failFirstCheck = false } = {}) {
  const dataRoot = await testDirectory('storage-controlled-create-');
  const registry = new StorageRegistry();
  const copies = [];
  const filePaths = new Set();
  const fileKeys = new Map();
  const unavailable = new Set();
  const rejectedPrimaries = new Set();
  const unhealthy = new Set();
  const topology = new Map();
  let checked = 0;
  let inspected = 0;
  const identity = (path) => ({
    location: path,
    ...(fileKeys.has(path) ? { fileKey: fileKeys.get(path) } : {}),
  });
  const openBackend = ({ path }, { instanceId }) => {
    if (unavailable.has(instanceId)) throw new Error('Unavailable test instance');
    filePaths.add(path);
    return {
      storage: {
        transaction: async (_context, operation) => operation(instanceId),
        accounts: { get: async () => instanceId },
        goals: { versions: () => instanceId },
        intelligence: { memory: { recentMemory: { count: async () => instanceId } } },
      },
      synchronousWrites: {
        async checkHealth() {
          if (unhealthy.has(instanceId)) throw new Error('Unhealthy test instance');
        },
        async configure(config) {
          if (config?.role === 'primary' && rejectedPrimaries.has(instanceId))
            throw new Error('Rejected primary');
          topology.set(instanceId, config?.role);
        },
      },
      migration: {
        async identify() {
          return identity(path);
        },
        async inspect() {
          inspected++;
          return fingerprint;
        },
      },
      async check() {
        checked++;
        if (failFirstCheck && checked === 1) throw new Error('Private path from the backend');
        return { schemaVersion: 1, rowCount: 10, mainBytes: 4096, walBytes: 0 };
      },
      async close() {},
    };
  };
  registry.registerFormat({
    ...format,
    managedConfigSchema: format.configSchema,
    canCopyManagedFrom: (source) => source.format === format.format,
    async identify({ path }) {
      if (!filePaths.has(path)) throw new MissingStorageDataError();
      return identity(path);
    },
    async provisionManagedCopy(config, context, source, options) {
      copies.push([
        context.managedOperationId,
        config.path,
        options.method,
        (await source.identify()).location,
      ]);
      options.onProgress({ completed: 10, total: 10 });
      return openBackend(config, context);
    },
    create: async (...args) => openBackend(...args),
  });
  const seen = [];
  async function open(storageStartupOperationId, assertStartupMigrationCurrent) {
    const manager = await StorageManager.open({
      registry,
      initial: { ...format, config: { path: 'source' } },
      dataRoot,
      exclusive: true,
      supportsStorageStartup: true,
      storageStartupOperationId,
      assertStartupMigrationCurrent,
      async reportStartupMigration(progress) {
        seen.push(progress);
      },
    });
    t.after(() => manager.close());
    return manager;
  }
  return {
    open,
    copies,
    seen,
    unavailable,
    rejectedPrimaries,
    unhealthy,
    topology,
    fileKeys,
    checked: () => checked,
    inspected: () => inspected,
  };
}

const createStorage = {
  action: 'create',
  operationId: 'startup-copy',
  expectedRevision: 1,
  format: { type: format.type, format: format.format, formatVersion: format.formatVersion },
  config: { path: 'target' },
};

test('publish a synchronous target online after active operations drain, preserving cached nested stores', async (t) => {
  const { open, rejectedPrimaries, topology } = await controlledCreation(t);
  const beforeCreation = await open();
  await beforeCreation.executeStorageCommand(createStorage);
  await beforeCreation.close();
  const manager = await open(createStorage.operationId);
  const {
    accounts,
    goals,
    intelligence: {
      memory: { recentMemory },
    },
  } = manager.storage;
  const layout = await manager.layout.read();
  const online = {
    action: 'requestPrimary',
    operationId: 'switch-online',
    expectedRevision: layout.configRevision,
    targetId: second,
    online: true,
  };
  assert.deepEqual(
    [...topology],
    [
      [second, 'peer'],
      [first, 'primary'],
    ],
  );
  assert.equal(await accounts.get(), first);
  assert.equal(goals.versions(), first);
  assert.equal(await recentMemory.count(), first);
  rejectedPrimaries.add(second);
  await assert.rejects(manager.executeStorageCommand(online), { code: 'unavailable' });
  assert.equal((await manager.layout.read()).primaryStorageId, first);
  assert.equal(topology.get(first), 'primary');
  assert.equal(topology.get(second), 'peer');
  rejectedPrimaries.delete(second);

  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const active = manager.storage.transaction({}, async (id) => {
    entered.resolve();
    await release.promise;
    return id;
  });
  await entered.promise;
  const identified = Promise.withResolvers();
  const migration = manager.getBackend(second).migration;
  const identify = migration.identify.bind(migration);
  migration.identify = async () => {
    const identity = await identify();
    identified.resolve();
    return identity;
  };
  const switchResult = manager.executeStorageCommand(online);
  let readCompleted = false;
  let queuedRead;
  try {
    await identified.promise;
    await new Promise((done) => setImmediate(done));
    queuedRead = accounts.get().then((id) => {
      readCompleted = true;
      return id;
    });
    await new Promise((done) => setImmediate(done));
    assert.equal(manager.snapshot().primaryStorageId, first);
    assert.equal(readCompleted, false);
  } finally {
    release.resolve();
  }
  assert.equal(await active, first);
  const result = await switchResult;
  assert.equal(result.restartRequired, undefined);
  assert.equal(result.snapshot.primaryStorageId, second);
  assert.equal(result.snapshot.publication.state, 'committed');
  assert.equal(await queuedRead, second);
  assert.equal(await accounts.get(), second);
  assert.equal(goals.versions(), second);
  assert.equal(await recentMemory.count(), second);
  assert.equal(topology.get(first), 'peer');
  assert.equal(topology.get(second), 'primary');
  assert.deepEqual(
    (await manager.layout.read()).synchronousStorageIds,
    layout.synchronousStorageIds,
  );
  assert.deepEqual(await manager.executeStorageCommand(online), result);
  const reversed = await manager.executeStorageCommand({
    ...online,
    operationId: 'switch-online-back',
    expectedRevision: result.snapshot.configRevision,
    targetId: first,
  });
  assert.equal(reversed.restartRequired, undefined);
  assert.equal(reversed.snapshot.primaryStorageId, first);
  assert.equal(await accounts.get(), first);
});

test('persist a synchronous primary request until restart and fail closed when an enabled peer is missing', async (t) => {
  const { open, topology, unavailable } = await controlledCreation(t);
  const beforeCreation = await open();
  await beforeCreation.executeStorageCommand(createStorage);
  await beforeCreation.close();
  const manager = await open(createStorage.operationId);
  const beforeSwitch = await manager.layout.read();
  const command = {
    action: 'requestPrimary',
    operationId: 'switch-after-restart',
    expectedRevision: beforeSwitch.configRevision,
    targetId: second,
  };
  const queued = await manager.executeStorageCommand(command);
  assert.equal(queued.restartRequired, true);
  assert.equal(queued.snapshot.primaryStorageId, first);
  assert.equal(queued.snapshot.publication.state, 'pending');
  assert.equal(topology.get(first), 'primary');
  await manager.close();
  const restarted = await open();
  assert.equal(restarted.snapshot().primaryStorageId, second);
  assert.equal(restarted.snapshot().publication.state, 'committed');
  assert.equal(topology.get(second), 'primary');
  assert.deepEqual(
    (await restarted.layout.read()).synchronousStorageIds,
    beforeSwitch.synchronousStorageIds,
  );
  await restarted.close();
  unavailable.add(first);
  await assert.rejects(open(), /storage_synchronous_member_unavailable/);
});

test('close waits for admitted storage operations before closing synchronous peers', async (t) => {
  const { open } = await controlledCreation(t);
  const beforeCreation = await open();
  await beforeCreation.executeStorageCommand(createStorage);
  await beforeCreation.close();
  const manager = await open(createStorage.operationId);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const active = manager.storage.transaction({}, async (id) => {
    entered.resolve();
    await release.promise;
    assert.equal(await manager.storage.accounts.get(), first);
    return id;
  });
  await entered.promise;
  let closed = false;
  const closing = manager.close().then(() => {
    closed = true;
  });
  try {
    await assert.rejects(manager.storage.accounts.get(), /storage_route_unavailable/);
    await new Promise((done) => setImmediate(done));
    assert.equal(closed, false);
  } finally {
    release.resolve();
  }
  assert.equal(await active, first);
  await closing;
});

test('reject replacement of the original primary after its first synchronous copy', async (t) => {
  const { open, fileKeys } = await controlledCreation(t);
  fileKeys.set('source', 'source-inode');
  const beforeCreation = await open();
  await beforeCreation.executeStorageCommand(createStorage);
  await beforeCreation.close();
  const created = await open(createStorage.operationId);
  assert.equal(created.snapshot().primaryStorageId, first);
  await created.close();
  fileKeys.set('source', 'replacement-inode');
  await assert.rejects(open(), /identity_changed/);
});

test('reject online and restart cutover to a reachable target that fails its health check', async (t) => {
  const { open, topology, unhealthy } = await controlledCreation(t);
  const beforeCreation = await open();
  await beforeCreation.executeStorageCommand(createStorage);
  await beforeCreation.close();
  const manager = await open(createStorage.operationId);
  const layout = await manager.layout.read();
  unhealthy.add(second);
  const request = {
    action: 'requestPrimary',
    operationId: 'unhealthy-online',
    expectedRevision: layout.configRevision,
    targetId: second,
  };
  await assert.rejects(manager.executeStorageCommand({ ...request, online: true }));
  assert.equal((await manager.layout.read()).primaryStorageId, first);
  assert.equal(topology.get(first), 'primary');
  const queued = await manager.executeStorageCommand({
    ...request,
    operationId: 'unhealthy-restart',
  });
  assert.equal(queued.restartRequired, true);
  await manager.close();
  const restarted = await open();
  assert.equal(restarted.snapshot().primaryStorageId, first);
  assert.equal(restarted.snapshot().publication.state, 'rejected');
});

test('reserve a standard instance and publish it only after its selected cold migration', async (t) => {
  const { open, copies, checked, inspected, seen } = await controlledCreation(t);
  const manager = await open();
  const create = { ...createStorage, makePrimary: true };
  const queued = await manager.executeStorageCommand(create);
  assert.equal(queued.storageStartupOperationId, create.operationId);
  assert.equal(queued.restartRequired, true);
  assert.equal(queued.snapshot.formats[0].physicalCopyAvailable, true);
  assert.deepEqual(queued.snapshot.instances.at(-1).creation, {
    operationId: create.operationId,
    state: 'pending',
  });
  assert.deepEqual(
    (await manager.layout.read()).activeStorages.map(({ id }) => id),
    [first],
  );
  await assert.rejects(manager.executeStorageCommand({ ...create, copyMethod: 'physical' }), {
    code: 'conflict',
  });
  await manager.close();

  const ordinary = await open('some-other-operation');
  assert.equal(ordinary.snapshot().primaryStorageId, first);
  assert.equal(copies.length, 0);
  await ordinary.close();

  const migrated = await open(create.operationId);
  assert.deepEqual(copies, [[create.operationId, 'target', 'logical', 'source']]);
  assert.equal(checked(), 1);
  assert.equal(inspected(), 0);
  assert.deepEqual(seen, [
    { phase: 'copy' },
    { phase: 'copy', completed: 10, total: 10 },
    { phase: 'check' },
  ]);
  assert.equal(migrated.snapshot().primaryStorageId, second);
  assert.deepEqual((await migrated.layout.read()).synchronousStorageIds, [first, second]);
  assert.equal((await migrated.executeStorageCommand(create)).restartRequired, undefined);
});

test('offer an identity-preserving retry after the target check fails', async (t) => {
  const { open, copies, checked, inspected } = await controlledCreation(t, {
    failFirstCheck: true,
  });
  const manager = await open();
  await manager.executeStorageCommand({
    ...createStorage,
    copyMethod: 'physical',
    verifyData: true,
  });
  await manager.close();

  const failed = await open(createStorage.operationId);
  assert.equal(failed.snapshot().primaryStorageId, first);
  assert.equal(failed.getBackend(second), undefined);
  const snapshot = (await failed.executeStorageCommand({ action: 'list' })).snapshot;
  assert.deepEqual(snapshot.instances.at(-1).creation, {
    operationId: createStorage.operationId,
    state: 'failed',
    phase: 'checking',
    error: 'storage_creation_check_failed',
  });
  const retry = {
    action: 'retryCreate',
    operationId: createStorage.operationId,
    targetId: second,
    expectedRevision: snapshot.configRevision,
  };
  const queued = await failed.executeStorageCommand(retry);
  assert.equal(queued.storageStartupOperationId, createStorage.operationId);
  assert.deepEqual(await failed.executeStorageCommand(retry), queued);
  await failed.close();

  const migrated = await open(createStorage.operationId);
  assert.ok(migrated.getBackend(second));
  assert.equal(checked(), 2);
  assert.equal(inspected(), 2);
  assert.deepEqual(
    copies,
    Array(2).fill([createStorage.operationId, 'target', 'physical', 'source']),
  );
});

test('reserve space for creation outcomes before accepting a request or retry', async (t) => {
  async function fillLayout(manager) {
    const current = await manager.layout.read();
    const filler = {
      id: 'auxiliary-padding-1-001',
      type: 'auxiliary',
      format: 'padding',
      formatVersion: 1,
      formatComment: 'Unopened filler',
      config: { padding: 'x'.repeat(1024 * 1024 - 4096) },
    };
    return manager.layout.compareAndSwap(current.configRevision, async (layout) => ({
      ...layout,
      activeStorages: [...layout.activeStorages, filler],
    }));
  }
  const initial = await controlledCreation(t);
  const manager = await initial.open();
  const tight = await fillLayout(manager);
  await assert.rejects(
    manager.executeStorageCommand({ ...createStorage, expectedRevision: tight.configRevision }),
    { code: 'conflict' },
  );
  assert.equal((await manager.layout.read()).storageCreations, undefined);
  await manager.close();
  const reopened = await initial.open(createStorage.operationId);
  assert.equal(reopened.snapshot().primaryStorageId, first);
  assert.deepEqual(initial.copies, []);

  const retryCase = await controlledCreation(t, { failFirstCheck: true });
  const beforeFailure = await retryCase.open();
  await beforeFailure.executeStorageCommand(createStorage);
  await beforeFailure.close();
  const failed = await retryCase.open(createStorage.operationId);
  const tightRetry = await fillLayout(failed);
  await assert.rejects(
    failed.executeStorageCommand({
      action: 'retryCreate',
      operationId: createStorage.operationId,
      targetId: second,
      expectedRevision: tightRetry.configRevision,
    }),
    { code: 'conflict' },
  );
  assert.equal((await failed.layout.read()).storageCreations[0].state, 'failed');
});

test('an expired startup attempt cannot publish an otherwise healthy copy', async (t) => {
  const { open, checked } = await controlledCreation(t);
  const manager = await open();
  await manager.executeStorageCommand({ ...createStorage, makePrimary: true });
  await manager.close();
  let checkedDeadline = false;
  const failed = await open(createStorage.operationId, () => {
    checkedDeadline = true;
    throw new Error('storage_creation_interrupted');
  });
  assert.equal(checkedDeadline, true);
  assert.equal(checked(), 1);
  assert.equal(failed.snapshot().primaryStorageId, first);
  assert.equal(failed.getBackend(second), undefined);
  const { snapshot } = await failed.executeStorageCommand({ action: 'list' });
  assert.deepEqual(snapshot.instances.at(-1).creation, {
    operationId: createStorage.operationId,
    state: 'failed',
    phase: 'publishing',
    error: 'storage_creation_interrupted',
  });
});

function setup(dataRoot, { onClose, onOpen } = {}) {
  const opened = [];
  const closed = [];
  const registry = new StorageRegistry();
  registry.registerFormat({
    ...format,
    async identify({ path }) {
      return { location: path };
    },
    async create(config, { instanceId }) {
      if (config.path === 'unavailable') throw new Error('Backend is unavailable');
      opened.push(instanceId);
      await onOpen?.(instanceId);
      const service = {
        async transaction(_context, operation) {
          return operation(instanceId);
        },
      };
      return {
        storage: service,
        migration: {
          async identify() {
            return { location: config.path };
          },
          async inspect() {
            return fingerprint;
          },
        },
        async close() {
          closed.push(instanceId);
          await onClose?.(instanceId);
        },
      };
    },
  });
  const initial = { ...format, config: { path: 'original', secret: 'not-for-the-client' } };
  return { opened, closed, registry, initial, dataRoot, exclusive: true };
}

test('persist the initial layout and keep the current route pinned until shutdown', async (t) => {
  const config = setup(await testDirectory('storage-route-'));
  const manager = await StorageManager.open(config);
  t.after(() => manager.close());
  const initial = manager.snapshot();
  assert.equal(initial.primaryStorageId, first);
  assert.equal(initial.configRevision, 1);
  assert.ok(!JSON.stringify(initial).includes('not-for-the-client'));
  const persisted = JSON.parse(await readFile(join(config.dataRoot, 'db.json'), 'utf8'));
  assert.equal(persisted.primaryStorageId, first);
  const next = await manager.layout.compareAndSwap(1, async (current) => ({
    primaryStorageId: first,
    activeStorages: [
      ...current.activeStorages,
      { ...current.activeStorages[0], id: second, config: { path: 'target' } },
    ],
  }));
  assert.equal(next.configRevision, 2);
  await assert.rejects(
    manager.layout.compareAndSwap(1, async (current) => current),
    {
      message: 'storage_config_revision_conflict',
    },
  );
  assert.deepEqual(manager.snapshot(), initial);
  assert.equal(await manager.storage.transaction({}, async (instance) => instance), first);
  await manager.close();
  const reopened = await StorageManager.open(config);
  t.after(() => reopened.close());
  await assert.rejects(
    reopened.layout.compareAndSwap(2, async (current) => ({
      ...current,
      primaryStorageId: second,
    })),
    /storage_primary_change_requires_publication/,
  );
  await reopened.requestPrimaryPublication({
    operationId: 'pin-until-restart',
    sourceId: first,
    targetId: second,
    expectedRevision: 2,
    evidence: {
      sourceIdentity: { location: 'original' },
      targetIdentity: { location: 'target' },
      fingerprint,
    },
  });
  assert.equal(await reopened.storage.transaction({}, async (instance) => instance), first);
  await reopened.close();
  const published = await StorageManager.open(config);
  t.after(() => published.close());
  assert.equal(published.snapshot().primaryStorageId, second);
  assert.equal(await published.storage.transaction({}, async (instance) => instance), second);
  assert.deepEqual(config.opened, [first, first, second, first, second]);
  assert.strictEqual(published.close(), published.close());
  await published.close();
  assert.deepEqual(config.closed, [first, first, second, first, second]);
  assert.equal(published.getBackend(second), undefined);
});

test('reject duplicate formats and expose unavailable followers without using them for routing', async (t) => {
  const config = setup(await testDirectory('storage-unavailable-'));
  assert.throws(() => config.registry.registerFormat(format), /Duplicate storage format/);
  const registryView = config.registry.listFormats();
  registryView[0].configSchema.type = 'tampered';
  assert.equal(config.registry.listFormats()[0].configSchema.type, 'object');
  const manager = await StorageManager.open(config);
  t.after(() => manager.close());
  await manager.layout.compareAndSwap(1, async (current) => ({
    primaryStorageId: first,
    activeStorages: [
      ...current.activeStorages,
      { ...current.activeStorages[0], id: second, config: { path: 'unavailable' } },
    ],
  }));
  await manager.close();
  const reopened = await StorageManager.open(config);
  t.after(() => reopened.close());
  const failed = reopened.snapshot().instances.find((instance) => instance.id === second);
  assert.equal(failed?.state, 'failed');
  assert.equal(failed?.reason, 'open_failed');
  assert.equal(reopened.getBackend(second), undefined);
  assert.equal(await reopened.storage.transaction({}, async (instance) => instance), first);
});

test('close an invalid startup and fail closed when a published layout disappears', async (t) => {
  const config = setup(await testDirectory('storage-missing-layout-'));
  await assert.rejects(
    StorageManager.open({ ...config, initial: { ...config.initial, config: {} } }),
    /standard-test-1-001: invalid_config/,
  );
  const manager = await StorageManager.open(config);
  await manager.close();
  await writeFile(join(config.dataRoot, 'db', '.storage-layout-recovery'), '{"state":"uncertain"}');
  await rm(join(config.dataRoot, 'db.json'));
  await assert.rejects(StorageManager.open(config), { message: 'storage_layout_missing' });
  assert.deepEqual(config.opened, [first]);
});

test('refuse to recreate published SQLite data after the file disappears', async (t) => {
  const dataRoot = await testDirectory('storage-missing-sqlite-');
  const registry = new StorageRegistry();
  for (const registration of [...sqliteV1StoragePlugin.create(), ...sqliteStoragePlugin.create()])
    registry.registerFormat(registration);
  const config = {
    dataRoot,
    exclusive: true,
    registry,
    initial: { type: 'standard', format: 'sqlite', formatVersion: 1, config: {} },
  };
  const database = join(dataRoot, 'db', 'pa.sqlite');
  const saved = join(dataRoot, 'db', 'saved.sqlite');
  const manager = await StorageManager.open(config);
  await manager.close();
  const persisted = await readFile(join(dataRoot, 'db.json'), 'utf8');
  await rename(database, saved);
  await assert.rejects(StorageManager.open(config), {
    message: 'Storage instance standard-sqlite-1-001: missing_data',
  });
  await assert.rejects(stat(database), { code: 'ENOENT' });
  assert.equal(await readFile(join(dataRoot, 'db.json'), 'utf8'), persisted);
  await rename(saved, database);
  const alias = join(dataRoot, 'db', 'alias.sqlite');
  await link(database, alias);
  await assert.rejects(StorageManager.open(config), (error) => {
    assert.equal(error.message, 'Storage instance standard-sqlite-1-001: open_failed');
    assert.match(error.cause.message, /multiple hard links/);
    return true;
  });
  assert.equal((await stat(database)).nlink, 2);
  await rm(alias);
  const reopened = await StorageManager.open(config);
  t.after(() => reopened.close());
  assert.equal(reopened.snapshot().primaryStorageId, 'standard-sqlite-1-001');
});

test('retry a transient close only for the remaining backend before releasing ownership', async (t) => {
  const dataRoot = await testDirectory('storage-retry-close-');
  const initial = await StorageManager.open(setup(dataRoot));
  t.after(() => initial.close());
  await initial.layout.compareAndSwap(1, async (current) => ({
    primaryStorageId: first,
    activeStorages: [
      ...current.activeStorages,
      { ...current.activeStorages[0], id: second, config: { path: 'follower' } },
    ],
  }));
  await initial.close();
  let failed = false;
  const config = setup(dataRoot, {
    onClose(id) {
      if (id === second && !failed) {
        failed = true;
        throw new Error('Transient close failure');
      }
    },
  });
  const manager = await StorageManager.open(config);
  t.after(() => manager.close());
  const closing = manager.close();
  assert.strictEqual(manager.close(), closing);
  await assert.rejects(closing, /Could not close all storage instances/);
  assert.equal(manager.getBackend(second), undefined);
  await assert.rejects(StorageManager.open(config), { message: 'storage_in_use' });
  await manager.close();
  assert.deepEqual(config.closed, [first, second, second]);
  const reopened = await StorageManager.open(config);
  t.after(() => reopened.close());
  assert.equal(reopened.snapshot().primaryStorageId, first);
});

test('retry remaining cleanup if startup aborts after opening a backend', async (t) => {
  const dataRoot = await testDirectory('storage-startup-cleanup-');
  const initial = await StorageManager.open(setup(dataRoot));
  await initial.close();
  let attempts = 0;
  const config = setup(dataRoot, {
    async onOpen() {
      await initial.layout.compareAndSwap(1, async (current) => ({
        primaryStorageId: current.primaryStorageId,
        activeStorages: current.activeStorages,
      }));
    },
    onClose() {
      if (++attempts === 1) throw new Error('Transient close failure');
    },
  });
  await assert.rejects(StorageManager.open(config), {
    message: 'storage_config_revision_conflict',
  });
  assert.equal(attempts, 2);
  const reopened = await StorageManager.open(setup(dataRoot));
  t.after(() => reopened.close());
  assert.equal(reopened.snapshot().primaryStorageId, first);
});

test('exclude competing owners, recover confirmed dead claims, and reject malformed claims', async (t) => {
  const config = setup(await testDirectory('storage-owner-'));
  const owners = join(config.dataRoot, 'db', '.runtime-owners');
  const ownerModule = new URL('../../packages/fs/dist/index.js', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { acquirePrivateProcessOwner } = await import(${JSON.stringify(ownerModule)});
await acquirePrivateProcessOwner(process.argv[1]);
console.log('ready');
setInterval(() => {}, 1000);`,
      owners,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
  });
  await Promise.race([
    once(child.stdout, 'data'),
    exited.then(() => Promise.reject(new Error('Storage owner process failed to start'))),
  ]);
  await assert.rejects(StorageManager.open(config), { message: 'storage_in_use' });
  assert.equal((await readdir(owners)).length, 1);
  child.kill();
  await exited;
  const manager = await StorageManager.open(config);
  t.after(() => manager.close());
  assert.equal((await readdir(owners)).length, 1);
  await manager.close();
  await mkdir(owners, { recursive: true });
  await writeFile(join(owners, 'unknown-owner'), '');
  await assert.rejects(StorageManager.open(config), { message: 'storage_in_use' });
  assert.deepEqual(await readdir(owners), ['unknown-owner']);
});
