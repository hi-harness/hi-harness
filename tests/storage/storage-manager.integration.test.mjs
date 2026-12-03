import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import { sqliteStoragePlugin } from '../../plugins/storage/sqlite/dist/index.js';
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
  for (const registration of sqliteStoragePlugin.create()) registry.registerFormat(registration);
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
