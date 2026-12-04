import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  StorageLayoutStore,
  StorageManager,
  StorageRegistry,
} from '../../packages/storage/dist/manager.js';
import { copyStorage } from '../../packages/storage/dist/migration.js';
import { sqliteV1StoragePlugin } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const sourceId = 'standard-test-1-001';
const targetId = 'standard-test-1-002';
const sourcePath = 'source';
const targetPath = 'target';
const schemaVersion = 1;

function fingerprint(value) {
  return {
    schemaVersion,
    sha256: createHash('sha256').update(value).digest('hex'),
    datasets: [],
  };
}

async function prepare(t, coldPreflight = true) {
  const dataRoot = await testDirectory('storage-publication-');
  const source = { value: 'baseline', identity: { location: sourcePath, fileKey: 'source-key' } };
  const target = { value: 'baseline', identity: { location: targetPath, fileKey: 'target-key' } };
  const fixtures = new Map([
    [sourcePath, source],
    [targetPath, target],
  ]);
  const format = {
    type: 'standard',
    format: 'test',
    formatVersion: 1,
    formatComment: 'Test storage',
  };
  const registry = new StorageRegistry();
  registry.registerFormat({
    ...format,
    configSchema: { definition: {}, parse: (config) => config },
    ...(coldPreflight
      ? {
          async identify({ path }) {
            return { ...fixtures.get(path).identity };
          },
        }
      : {}),
    async create({ path }, { instanceId }) {
      const fixture = fixtures.get(path);
      if (!fixture || fixture.unavailable) throw new Error('Backend unavailable');
      return {
        storage: {
          async transaction(_context, operation) {
            return operation(instanceId);
          },
        },
        migration: {
          async identify() {
            return { ...fixture.identity };
          },
          async inspect() {
            return fingerprint(fixture.value);
          },
        },
        async close() {},
      };
    },
  });
  const options = {
    dataRoot,
    exclusive: true,
    registry,
    initial: { ...format, config: { path: sourcePath } },
  };
  const open = async (overrides) => {
    const manager = await StorageManager.open({ ...options, ...overrides });
    t.after(() => manager.close());
    return manager;
  };
  const initial = await open();
  await initial.layout.compareAndSwap(1, async (current) => ({
    ...current,
    activeStorages: [
      ...current.activeStorages,
      { ...format, id: targetId, config: { path: targetPath } },
    ],
  }));
  await initial.close();
  const request = {
    operationId: 'publish-to-target',
    sourceId,
    targetId,
    expectedRevision: 2,
    evidence: {
      sourceIdentity: { ...source.identity },
      targetIdentity: { ...target.identity },
      fingerprint: fingerprint(source.value),
    },
  };
  return { dataRoot, open, request, source, target };
}

async function activeRoute(manager) {
  return manager.storage.transaction({}, async (instanceId) => instanceId);
}

test('refuse to bind a migration receipt when the format cannot identify files before reopen', async (t) => {
  const { open, request } = await prepare(t, false);
  const manager = await open();
  const before = await manager.layout.read();
  await assert.rejects(
    manager.requestPrimaryPublication(request),
    /storage_publication_preflight_unavailable/,
  );
  assert.deepEqual(await manager.layout.read(), before);
  await manager.close();
  const reopened = await open();
  assert.equal(await activeRoute(reopened), sourceId);
  assert.deepEqual(await reopened.layout.read(), before);
});

test('the public layout cannot initialize a route or complete a pending publication', async (t) => {
  const { open, request } = await prepare(t);
  const manager = await open();
  await manager.requestPrimaryPublication(request);
  const before = await manager.layout.read();
  assert.equal(manager.layout.finishPublication, undefined);
  assert.equal(StorageLayoutStore.prototype.finishPublication, undefined);
  await assert.rejects(
    manager.layout.transact(async (current) => {
      const pending = current.pendingPublication;
      delete current.pendingPublication;
      current.publications = [{ request: pending, result: { state: 'committed' } }];
      current.configRevision++;
      return { value: undefined, next: current };
    }),
    /storage_publication_history_conflict/,
  );
  await assert.rejects(
    manager.layout.compareAndSwap(3, async (current) => {
      delete current.pendingPublication;
      return current;
    }),
    /storage_publication_pending/,
  );
  assert.deepEqual(await manager.layout.read(), before);

  const unused = new StorageLayoutStore(await testDirectory('unmanaged-layout-'));
  await assert.rejects(
    unused.transact(async () => ({
      value: undefined,
      next: {
        configRevision: 1,
        primaryStorageId: sourceId,
        activeStorages: before.activeStorages,
      },
    })),
    /storage_layout_missing/,
  );
  assert.equal(await unused.read(), undefined);

  await manager.close();
  const verified = await open();
  assert.equal(await activeRoute(verified), targetId);
});

test('configuration callbacks cannot change the primary or repurpose a retained instance ID', async (t) => {
  const { open } = await prepare(t);
  const manager = await open();
  const before = await manager.layout.read();
  await assert.rejects(
    manager.layout.transact(async (current) => {
      current.primaryStorageId = targetId;
      return { value: undefined, next: { ...current, configRevision: 3 } };
    }),
    /storage_primary_change_requires_publication/,
  );
  await assert.rejects(
    manager.layout.compareAndSwap(2, async (current) => {
      current.primaryStorageId = targetId;
      return current;
    }),
    /storage_primary_change_requires_publication/,
  );
  for (const id of [sourceId, targetId]) {
    await assert.rejects(
      manager.layout.compareAndSwap(2, async (current) => {
        current.activeStorages.find((instance) => instance.id === id).config.path = 'repurposed';
        return current;
      }),
      /storage_instance_definition_conflict/,
    );
  }
  assert.deepEqual(await manager.layout.read(), before);
  assert.equal(await activeRoute(manager), sourceId);
});

test('publish once at exclusive startup and replay the same operation after later cutovers', async (t) => {
  const { open, request } = await prepare(t);
  const manager = await open();
  const queued = await manager.requestPrimaryPublication(request);
  assert.equal(queued.state, 'pending');
  assert.equal(await activeRoute(manager), sourceId);
  assert.deepEqual(await manager.requestPrimaryPublication(request), queued);
  await assert.rejects(
    manager.requestPrimaryPublication({ ...request, expectedRevision: 3 }),
    /storage_publication_operation_conflict/,
  );
  await manager.close();

  const nonOwner = await open({ exclusive: false });
  assert.equal(await activeRoute(nonOwner), sourceId);
  assert.equal(nonOwner.snapshot().publication.state, 'pending');
  await assert.rejects(
    nonOwner.requestPrimaryPublication(request),
    /storage_publication_requires_owner/,
  );
  await nonOwner.close();

  const published = await open();
  assert.equal(await activeRoute(published), targetId);
  assert.equal(published.snapshot().configRevision, 4);
  assert.deepEqual(published.snapshot().publication, { ...queued, state: 'committed' });
  assert.deepEqual(await published.requestPrimaryPublication(request), {
    ...queued,
    state: 'committed',
  });
  await assert.rejects(
    published.layout.compareAndSwap(4, async ({ primaryStorageId, activeStorages }) => ({
      primaryStorageId,
      activeStorages,
    })),
    /storage_publication_history_conflict/,
  );
  await published.requestPrimaryPublication({
    operationId: 'publish-back-to-source',
    sourceId: targetId,
    targetId: sourceId,
    expectedRevision: 4,
    evidence: {
      sourceIdentity: request.evidence.targetIdentity,
      targetIdentity: request.evidence.sourceIdentity,
      fingerprint: request.evidence.fingerprint,
    },
  });
  await published.close();

  const returned = await open();
  assert.equal(await activeRoute(returned), sourceId);
  assert.equal(returned.snapshot().configRevision, 6);
  assert.equal((await returned.requestPrimaryPublication(request)).state, 'committed');
  assert.equal((await returned.layout.read()).publications.length, 2);
});

for (const [scenario, reason, change] of [
  [
    'changes to the source',
    'source_changed',
    ({ source }) => {
      source.value = 'source accepted another write';
    },
  ],
  [
    'changes to the target',
    'target_changed',
    ({ target }) => {
      target.value = 'different target';
    },
  ],
  [
    'replacement of the target file',
    'target_changed',
    ({ target }) => {
      target.identity.fileKey = 'replacement-file';
    },
  ],
  [
    'an unavailable target',
    'backend_unavailable',
    ({ target }) => {
      target.unavailable = true;
    },
  ],
  [
    'a newer configuration revision',
    'configuration_changed',
    async ({ manager }) => {
      await manager.layout.compareAndSwap(3, async (current) => current);
    },
  ],
]) {
  test(`retain the old primary after ${scenario}`, async (t) => {
    const fixtures = await prepare(t);
    const { open, request } = fixtures;
    const manager = await open();
    await manager.requestPrimaryPublication(request);
    await change({ ...fixtures, manager });
    await manager.close();

    const recovered = await open();
    assert.equal(await activeRoute(recovered), sourceId);
    const rejected = await recovered.requestPrimaryPublication(request);
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.reason, reason);
    assert.equal(recovered.snapshot().publication.reason, reason);
  });
}

test('reject aliased copy evidence without recording a publication request', async (t) => {
  const { open, request } = await prepare(t);
  const manager = await open();
  await assert.rejects(
    manager.requestPrimaryPublication({
      ...request,
      evidence: { ...request.evidence, targetIdentity: request.evidence.sourceIdentity },
    }),
    /storage_migration_alias/,
  );
  assert.equal((await manager.layout.read()).pendingPublication, undefined);
});

test('recover a missing layout from the exact sealed publication and fail closed without sealed evidence', async (t) => {
  const { dataRoot, open, request, target } = await prepare(t);
  const layout = join(dataRoot, 'db.json');
  const evidence = join(dataRoot, 'db', '.storage-layout-recovery');
  const manager = await open();
  await manager.requestPrimaryPublication(request);
  await manager.close();

  const published = await open();
  assert.equal(await activeRoute(published), targetId);
  const committed = await readFile(layout);
  await published.close();
  target.value = 'write acknowledged by target after cutover';
  await rm(layout);

  const reconstructed = await open();
  assert.equal(await activeRoute(reconstructed), targetId);
  assert.deepEqual(await readFile(layout), committed);
  await reconstructed.close();

  // The layout replacement completed, but the process stopped before sealing its receipt.
  await writeFile(evidence, '{"state":"uncertain"}\n');
  const afterCommit = await open();
  assert.equal(await activeRoute(afterCommit), targetId);
  assert.equal((await afterCommit.layout.read()).publications.length, 1);
  await afterCommit.close();
  await rm(layout);
  await assert.rejects(open(), /storage_layout_missing/);
  await assert.rejects(readFile(layout), { code: 'ENOENT' });
});

async function prepareSqlite(t, inspectRequest) {
  const dataRoot = await testDirectory('sqlite-publication-');
  const registration = sqliteV1StoragePlugin.create()[0];
  const registry = new StorageRegistry();
  registry.registerFormat(registration);
  const initial = {
    type: registration.type,
    format: registration.format,
    formatVersion: registration.formatVersion,
    config: {},
  };
  const first = 'standard-sqlite-1-001';
  const second = 'standard-sqlite-1-002';
  const context = {
    scope: { tenantId: 't', accountId: 'a', agentId: 'agent' },
    principalId: 'a',
    requestId: 'request',
    traceId: 'trace',
  };
  const open = async () => {
    const manager = await StorageManager.open({ dataRoot, registry, initial, exclusive: true });
    t.after(() => manager.close());
    return manager;
  };
  const firstBoot = await open();
  await firstBoot.storage.transaction(context, (tx) =>
    tx.put('publication-fixture', { id: 'source-write', expectedRevision: null, value: 'source' }),
  );
  const candidate = await registration.create(
    {},
    {
      dataRoot,
      instanceId: second,
      mode: 'create-or-adopt',
      exclusive: true,
    },
  );
  await candidate.close();
  await firstBoot.layout.compareAndSwap(1, async (current) => ({
    ...current,
    activeStorages: [
      ...current.activeStorages,
      { ...initial, id: second, formatComment: registration.formatComment },
    ],
  }));
  await firstBoot.close();

  const source = await open();
  const old = source.getBackend(first).migration;
  const replica = source.getBackend(second).migration;
  const request = {
    operationId: 'first-sqlite-cutover',
    sourceId: first,
    targetId: second,
    expectedRevision: 2,
    evidence: await copyStorage(old, replica),
  };
  await inspectRequest?.(source, request);
  await source.requestPrimaryPublication(request);
  assert.equal(source.snapshot().primaryStorageId, first);
  const sourcePath = source.getBackend(first).storage.databasePath;
  const targetPath = source.getBackend(second).storage.databasePath;
  await source.close();
  return { open, first, second, context, sourcePath, targetPath };
}

test('reject a copy receipt for the reverse SQLite pair without binding identities', async (t) => {
  const { open, second } = await prepareSqlite(t, async (manager, request) => {
    const before = await manager.layout.read();
    const { sourceIdentity, targetIdentity } = request.evidence;
    await assert.rejects(
      manager.requestPrimaryPublication({
        ...request,
        evidence: {
          ...request.evidence,
          sourceIdentity: targetIdentity,
          targetIdentity: sourceIdentity,
        },
      }),
      /storage_publication_identity_changed/,
    );
    assert.deepEqual(await manager.layout.read(), before);
  });
  const manager = await open();
  assert.equal(manager.snapshot().primaryStorageId, second);
  assert.equal(manager.snapshot().publication.state, 'committed');
});

test('publish a verified SQLite copy in both directions through the Runtime storage manager', async (t) => {
  const { open, first, second, context } = await prepareSqlite(t);
  const target = await open();
  assert.equal(target.snapshot().primaryStorageId, second);
  assert.equal(
    (
      await target.storage.transaction(context, (tx) =>
        tx.get('publication-fixture', 'source-write'),
      )
    ).value,
    'source',
  );
  await target.storage.transaction(context, (tx) =>
    tx.put('publication-fixture', { id: 'target-write', expectedRevision: null, value: 'target' }),
  );
  const prior = target.getBackend(first).migration;
  await target.requestPrimaryPublication({
    operationId: 'return-sqlite-cutover',
    sourceId: second,
    targetId: first,
    expectedRevision: 4,
    evidence: await copyStorage(target.getBackend(second).migration, prior, {
      expectedTarget: await prior.inspect(),
    }),
  });
  await target.close();

  const restored = await open();
  assert.equal(restored.snapshot().primaryStorageId, first);
  assert.equal(
    (
      await restored.storage.transaction(context, (tx) =>
        tx.get('publication-fixture', 'target-write'),
      )
    ).value,
    'target',
  );
});

function withUnrelatedFile(path) {
  const database = new DatabaseSync(path);
  try {
    database.exec(
      "CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('foreign data')",
    );
  } finally {
    database.close();
  }
}

for (const role of ['source', 'target']) {
  test(`refuse to open a replaced ${role} SQLite file before schema migration`, async (t) => {
    const { open, first, second, sourcePath, targetPath } = await prepareSqlite(t);
    const replaced = role === 'source' ? sourcePath : targetPath;
    // Keep the original inode allocated so the replacement cannot reuse its identity.
    await rename(replaced, replaced + '.original');
    withUnrelatedFile(replaced);
    await chmod(replaced, 0o600);
    const before = await readFile(replaced);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (role === 'source') {
        await assert.rejects(open(), /standard-sqlite-1-001: identity_changed/);
      } else {
        const manager = await open();
        assert.equal(manager.snapshot().primaryStorageId, first);
        assert.equal(manager.snapshot().publication.reason, 'target_changed');
        assert.equal(manager.getBackend(second), undefined);
        assert.equal(
          manager.snapshot().instances.find(({ id }) => id === second).reason,
          'identity_changed',
        );
        await manager.close();
      }
    }
    assert.deepEqual(await readFile(replaced), before);
    await assert.rejects(readFile(replaced + '-wal'), { code: 'ENOENT' });
    const database = new DatabaseSync(replaced, { readOnly: true });
    try {
      assert.equal(database.prepare('PRAGMA user_version').get().user_version, 0);
      assert.equal(database.prepare('SELECT value FROM unrelated').get().value, 'foreign data');
      assert.deepEqual(
        database
          .prepare('SELECT name FROM sqlite_schema')
          .all()
          .map(({ name }) => name),
        ['unrelated'],
      );
    } finally {
      database.close();
    }
  });
}

function padLayout(layout, padding) {
  const [source] = layout.activeStorages;
  const extra = { ...source, id: 'standard-test-1-003', config: { path: 'padding', padding } };
  return { ...layout, activeStorages: [...layout.activeStorages, extra] };
}

function fillForPending(layout) {
  const maximum = 1024 * 1024;
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value, null, 2) + '\n');
  const padded = padLayout(layout, 'x'.repeat(maximum - bytes(padLayout(layout, ''))));
  assert.equal(bytes(padded), maximum, 'the pending operation itself fits');
  return padded.activeStorages.at(-1).config.padding;
}

test('reject a near-limit request before storing a pending publication that cannot finish', async (t) => {
  const { open, request } = await prepare(t);
  const manager = await open();
  const current = await manager.layout.read();
  const { evidence, ...input } = request;
  const pending = {
    ...input,
    expectedRevision: 3,
    sourceIdentity: evidence.sourceIdentity,
    targetIdentity: evidence.targetIdentity,
    schemaVersion: evidence.fingerprint.schemaVersion,
    digest: evidence.fingerprint.sha256,
  };
  const padding = fillForPending({ ...current, configRevision: 4, pendingPublication: pending });
  const before = await manager.layout.compareAndSwap(2, async (layout) =>
    padLayout(layout, padding),
  );
  await assert.rejects(
    manager.requestPrimaryPublication({ ...request, expectedRevision: 3 }),
    /storage_publication_layout_capacity/,
  );
  assert.deepEqual(await manager.layout.read(), before);
  await manager.close();
  const restarted = await open();
  assert.equal(await activeRoute(restarted), sourceId);
});

test('preserve space to finish a pending publication during later configuration changes', async (t) => {
  const { open, request } = await prepare(t);
  const manager = await open();
  await manager.requestPrimaryPublication(request);
  const before = await manager.layout.read();
  const padding = fillForPending({ ...before, configRevision: 4 });
  await assert.rejects(
    manager.layout.compareAndSwap(3, async (current) => padLayout(current, padding)),
    /storage_publication_layout_capacity/,
  );
  assert.deepEqual(await manager.layout.read(), before);
  await manager.close();
  const restarted = await open();
  assert.equal(await activeRoute(restarted), targetId);
});
