import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import { sqliteStoragePlugin } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createLegacySqliteFormat,
  sqliteV1StoragePlugin,
} from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const [legacy] = sqliteV1StoragePlugin.create();
const [split] = sqliteStoragePlugin.create();
const legacyInitial = { type: 'standard', format: 'sqlite', formatVersion: 1, config: {} };
const initial = { type: 'standard', format: 'sqlite', formatVersion: 2, config: {} };
const legacyId = 'standard-sqlite-1-001';
const splitId = 'standard-sqlite-2-001';
const context = {
  scope: { tenantId: 'local', accountId: 'tester', agentId: 'default' },
  principalId: 'tester',
};

async function withRegistry(registrations, dataRoot, options) {
  const registry = new StorageRegistry();
  for (const registration of registrations) registry.registerFormat(registration);
  return StorageManager.open({ registry, dataRoot, exclusive: true, ...options });
}

function open(dataRoot, { source, target = split } = {}) {
  return withRegistry([target, ...(source ? [source] : [])], dataRoot, { initial, legacyInitial });
}

async function seed(dataRoot, collection) {
  const original = await legacy.create(
    {},
    {
      dataRoot,
      instanceId: legacyId,
      mode: 'create-or-adopt',
      exclusive: true,
    },
  );
  try {
    await original.storage.transaction(context, (tx) =>
      tx.put(collection, { id: 'record', expectedRevision: null, value: 'before' }),
    );
  } finally {
    await original.close();
  }
}

function value(storage, collection) {
  return storage.transaction(context, (tx) =>
    tx.get(
      collection,
      'record',
      collection === 'memory-idea-suggestions' ? 'memory' : 'conversations',
    ),
  );
}

test('a clean profile provisions checked v2 storage and keeps its ID across restarts', async () => {
  const dataRoot = await testDirectory('automatic-v2-');
  const first = await open(dataRoot);
  const established = await first.layout.read();
  await first.close();
  const second = await open(dataRoot);
  try {
    const reopened = await second.layout.read();
    assert.deepEqual(reopened, established);
    assert.equal(reopened.primaryStorageId, splitId);
    assert.equal(reopened.managedInstances[splitId].ready, true);
    await assert.rejects(stat(join(dataRoot, 'db', 'pa.sqlite')), { code: 'ENOENT' });
  } finally {
    await second.close();
  }
});

test('the registered legacy backend permits an automatic file upgrade from the pre-layout path', async () => {
  const dataRoot = await testDirectory('automatic-copy-');
  await seed(dataRoot, 'conversation-control');
  const manager = await open(dataRoot, { source: legacy });
  try {
    const layout = await manager.layout.read();
    assert.equal(layout.primaryStorageId, splitId);
    assert.deepEqual(layout.synchronousStorageIds, [legacyId, splitId]);
    assert.equal(layout.storageCreations[0].method, 'physical');
    assert.equal(layout.storageCreations[0].state, 'completed');
    assert.equal((await value(manager.storage, 'conversation-control')).value, 'before');
    assert.equal(layout.scheduledRetirements[0].targetId, legacyId);
    await manager.storage.transaction(context, (tx) =>
      tx.put(
        'memory-idea-suggestions',
        {
          id: 'record',
          expectedRevision: null,
          value: { suggestions: [] },
        },
        'memory',
      ),
    );
    assert.deepEqual((await value(manager.storage, 'memory-idea-suggestions')).value, {
      suggestions: [],
    });
    assert.deepEqual(
      (await value(manager.getBackend(legacyId).storage, 'memory-idea-suggestions')).value,
      { suggestions: [] },
    );
  } finally {
    await manager.close();
  }
});

test('a writer on the same legacy file prevents publishing a stale v2 snapshot', async () => {
  const dataRoot = await testDirectory('automatic-copy-source-');
  const competingRoot = await testDirectory('automatic-copy-writer-');
  const databasePath = join(dataRoot, 'db', 'pa.sqlite');
  const collection = 'conversation-control';
  const explicitLegacy = { ...legacyInitial, config: { databasePath } };
  const original = await withRegistry([legacy], dataRoot, { initial: explicitLegacy });
  try {
    await original.storage.transaction(context, (tx) =>
      tx.put(collection, { id: 'record', expectedRevision: null, value: 'before' }),
    );
  } finally {
    await original.close();
  }

  const target = {
    ...split,
    fileUpgrade: {
      ...split.fileUpgrade,
      async copy(config, provision, source, options) {
        const copied = await split.fileUpgrade.copy(config, provision, source, options);
        try {
          const writer = await withRegistry([legacy], competingRoot, { initial: explicitLegacy });
          try {
            await writer.storage.transaction(context, (tx) =>
              tx.put(collection, { id: 'concurrent', expectedRevision: null, value: 'committed' }),
            );
          } finally {
            await writer.close();
          }
          return copied;
        } catch (error) {
          await copied.close();
          throw error;
        }
      },
    },
  };
  const manager = await open(dataRoot, { source: legacy, target });
  try {
    const layout = await manager.layout.read();
    assert.equal(layout.primaryStorageId, legacyId);
    assert.equal(layout.storageCreations[0].state, 'failed');
    assert.equal(layout.storageCreations[0].error, 'storage_creation_source_changed');
    assert.equal(layout.scheduledRetirements, undefined);
    const record = await manager.storage.transaction(context, (tx) =>
      tx.get(collection, 'concurrent'),
    );
    assert.equal(record.value, 'committed');
  } finally {
    await manager.close();
  }
});

test('a loaded backend with unmapped legacy rows leaves v1 primary and can retry after a restart', async () => {
  const dataRoot = await testDirectory('automatic-failed-upgrade-');
  await seed(dataRoot, 'external-label');
  const manager = await open(dataRoot, { source: legacy });
  const failedLayout = await manager.layout.read();
  try {
    assert.equal(failedLayout.primaryStorageId, legacyId);
    assert.equal(failedLayout.storageCreations[0].state, 'failed');
    assert.deepEqual(
      failedLayout.activeStorages.map(({ id }) => id),
      [legacyId],
    );
    assert.equal((await value(manager.storage, 'external-label')).value, 'before');
  } finally {
    await manager.close();
  }
  const second = await open(dataRoot, {
    source: createLegacySqliteFormat({
      legacyCollectionDomains: { 'external-label': 'conversations' },
    }),
  });
  try {
    const layout = await second.layout.read();
    assert.equal(layout.primaryStorageId, splitId);
    assert.equal(
      layout.storageCreations[0].operationId,
      failedLayout.storageCreations[0].operationId,
    );
    assert.equal(layout.storageCreations[0].state, 'completed');
  } finally {
    await second.close();
  }
});

test('unavailable v1 resumes a reserved empty v2 and retains the original file after publishing', async () => {
  const dataRoot = await testDirectory('automatic-empty-cutover-');
  await seed(dataRoot, 'conversation-control');
  const legacyPath = join(dataRoot, 'db', 'pa.sqlite');
  const before = await readFile(legacyPath);
  const interruption = {
    ...split,
    async provisionManaged(config, context) {
      const target = await split.provisionManaged(config, context);
      await target.close();
      throw new Error('interrupted after preparing empty v2');
    },
  };
  await assert.rejects(open(dataRoot, { target: interruption }), /interrupted after preparing/);
  const reservation = JSON.parse(await readFile(join(dataRoot, 'db.json'), 'utf8'));
  assert.equal(reservation.primaryStorageId, legacyId);
  assert.equal(reservation.emptyStartup.target.id, splitId);
  assert.deepEqual(await readFile(legacyPath), before);

  const manager = await open(dataRoot);
  const published = await manager.layout.read();
  try {
    assert.equal(published.primaryStorageId, splitId);
    assert.deepEqual(published.synchronousStorageIds, [splitId]);
    assert.deepEqual(
      published.activeStorages.map(({ id }) => id),
      [legacyId, splitId],
    );
    assert.equal(published.emptyStartup, undefined);
    assert.equal(published.scheduledRetirements, undefined);
    assert.equal(published.retiredStorages, undefined);
    assert.equal(
      published.managedInstances[splitId].operationId,
      reservation.emptyStartup.operationId,
    );
    assert.equal(await value(manager.storage, 'conversation-control'), null);
    assert.deepEqual(await readFile(legacyPath), before);
  } finally {
    await manager.close();
  }

  const reinstalled = await open(dataRoot, { source: legacy });
  try {
    assert.deepEqual(await reinstalled.layout.read(), published);
    assert.equal(await value(reinstalled.storage, 'conversation-control'), null);
    assert.equal(
      (await value(reinstalled.getBackend(legacyId).storage, 'conversation-control')).value,
      'before',
    );
  } finally {
    await reinstalled.close();
  }
});

test('startup accepts a migration retirement paused on the current legacy primary', async (t) => {
  for (const withPlugin of [true, false]) {
    await t.test(
      withPlugin ? 'migrate and set a fresh deadline' : 'preserve the legacy files',
      async () => {
        const dataRoot = await testDirectory('automatic-copy-paused-');
        const collection = 'conversation-control';
        await seed(dataRoot, collection);
        const first = await open(dataRoot, { source: legacy });
        let paused;
        try {
          const initial = await first.layout.read();
          const result = await first.executeStorageCommand({
            action: 'requestPrimary',
            targetId: legacyId,
            online: true,
            operationId: 'restore-legacy-primary',
            expectedRevision: initial.configRevision,
          });
          assert.equal(result.snapshot.primaryStorageId, legacyId);
          assert.equal(
            result.snapshot.instances.find(({ id }) => id === legacyId).lifecycle,
            undefined,
          );
          paused = await first.layout.read();
          assert.equal(paused.scheduledRetirements[0].retireAt, null);
        } finally {
          await first.close();
        }

        const restarted = await open(dataRoot, withPlugin ? { source: legacy } : {});
        try {
          const layout = await restarted.layout.read();
          const newPrimary = layout.primaryStorageId;
          assert.notEqual(newPrimary, splitId);
          assert.equal(layout.activeStorages.find(({ id }) => id === newPrimary).formatVersion, 2);
          assert.deepEqual(layout.managedInstances[splitId], paused.managedInstances[splitId]);
          assert.ok((await stat(join(dataRoot, 'db', 'pa.sqlite'))).size > 0);
          if (withPlugin) {
            assert.deepEqual(layout.synchronousStorageIds, [legacyId, splitId, newPrimary]);
            assert.deepEqual(
              layout.scheduledRetirements.map(({ targetId }) => targetId),
              [legacyId],
            );
            const deadline = layout.scheduledRetirements[0].retireAt;
            assert.ok(Math.abs(deadline - (Date.now() + 24 * 60 * 60 * 1000)) < 60_000);
            assert.notEqual(
              layout.scheduledRetirements[0].operationId,
              paused.scheduledRetirements[0].operationId,
            );
            assert.equal((await value(restarted.storage, collection)).value, 'before');
          } else {
            assert.deepEqual(layout.synchronousStorageIds, [newPrimary]);
            assert.deepEqual(layout.scheduledRetirements, []);
            assert.equal(await value(restarted.storage, collection), null);
          }
        } finally {
          await restarted.close();
        }
      },
    );
  }
});
