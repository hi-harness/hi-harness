import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import { copyStorage } from '../../packages/storage/dist/migration.js';
import { sqliteStoragePlugin } from '../../plugins/storage/sqlite/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const first = 'standard-sqlite-1-001';
const second = 'standard-sqlite-1-002';
const format = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const context = {
  scope: { tenantId: 'tenant', accountId: 'account', agentId: 'agent' },
  principalId: 'account',
  requestId: 'request',
  traceId: 'trace',
};

async function setup(t, wrap = (backend) => backend) {
  const dataRoot = await testDirectory('storage-retirement-');
  const registry = new StorageRegistry();
  const [registration] = sqliteStoragePlugin.create();
  registry.registerFormat({
    ...registration,
    async create(config, options) {
      return wrap(await registration.create(config, options), options.instanceId);
    },
    async provisionManaged(config, options) {
      return wrap(await registration.provisionManaged(config, options), options.instanceId);
    },
  });
  const open = async (exclusive = true) => {
    const manager = await StorageManager.open({
      registry,
      dataRoot,
      exclusive,
      initial: { ...format, config: {} },
    });
    t.after(() => manager.close());
    return manager;
  };
  const manager = await open();
  const { snapshot } = await manager.executeStorageCommand({
    action: 'create',
    operationId: 'create-second',
    expectedRevision: 1,
    format,
    config: {},
  });
  return { manager, open, revision: snapshot.configRevision };
}

function request(expectedRevision, changes = {}) {
  return {
    action: 'retire',
    targetId: second,
    operationId: 'retire-second',
    expectedRevision,
    ...changes,
  };
}

function put(storage, id) {
  return storage.transaction(context, (tx) =>
    tx.put('retirement-fixture', { id, expectedRevision: null, value: id }),
  );
}

function readRecord(path, id) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare('SELECT value FROM records WHERE collection = ? AND id = ?')
      .get('retirement-fixture', id)?.value;
  } finally {
    db.close();
  }
}

async function waitForCatchUp(manager) {
  const deadline = performance.now() + 3000;
  do {
    const { snapshot } = await manager.executeStorageCommand({ action: 'list' });
    if (snapshot.instances.some(({ id, progress }) => id === second && progress === 'caught_up'))
      return snapshot.configRevision;
    await sleep(15);
  } while (performance.now() < deadline);
  assert.fail('Storage replica did not catch up');
}

async function waitForSignal(promise, failure) {
  const timer = new AbortController();
  try {
    await Promise.race([
      promise,
      sleep(3000, undefined, { signal: timer.signal }).then(() => assert.fail(failure)),
    ]);
  } finally {
    timer.abort();
  }
}

test('retire a managed SQLite instance without deleting its file or reusing its ID', async (t) => {
  const { manager, open, revision } = await setup(t);
  const target = manager.getBackend(second);
  const identity = await target.migration.identify();
  await put(target.storage, 'preserved');

  await assert.rejects(
    manager.layout.compareAndSwap(revision, async (layout) => ({
      ...layout,
      activeStorages: layout.activeStorages.filter(({ id }) => id !== second),
    })),
    /storage_instance_change_requires_retirement/,
  );
  const command = request(revision);
  const { snapshot } = await manager.executeStorageCommand(command);
  assert.equal(snapshot.configRevision, revision + 1);
  assert.equal(snapshot.primaryStorageId, first);
  assert.equal(snapshot.instances.find(({ id }) => id === second).state, 'retired');
  assert.ok(!JSON.stringify(snapshot).includes(identity.location));
  assert.equal(manager.getBackend(second), undefined);
  assert.equal(readRecord(identity.location, 'preserved'), JSON.stringify('preserved'));
  const layout = await manager.layout.read();
  assert.equal(layout.managedInstances[second], undefined);
  const proof = layout.retiredStorages[0].cleanupProof;
  assert.deepEqual(proof.config, {});
  assert.deepEqual(proof.identity, identity);
  assert.ok(
    proof.files.some(({ name, fileKey }) => name === 'pa.sqlite' && fileKey === identity.fileKey),
  );
  await assert.rejects(
    manager.layout.compareAndSwap(snapshot.configRevision, async (layout) => ({
      ...layout,
      retiredStorages: [],
    })),
    /storage_instance_change_requires_retirement/,
  );

  await manager.close();
  const reopened = await open();
  assert.equal(reopened.getBackend(second), undefined);
  assert.equal(
    (await reopened.executeStorageCommand(command)).snapshot.configRevision,
    snapshot.configRevision,
  );
  const next = await reopened.executeStorageCommand({
    action: 'create',
    operationId: 'create-third',
    expectedRevision: snapshot.configRevision,
    format,
    config: {},
  });
  assert.ok(
    next.snapshot.instances.some(
      ({ id, state }) => id === 'standard-sqlite-1-003' && state === 'ready',
    ),
  );
  assert.equal(readRecord(identity.location, 'preserved'), JSON.stringify('preserved'));
});

test('reject retirement of the primary, a stale command, or a pending publication destination', async (t) => {
  const { manager, revision } = await setup(t);
  await assert.rejects(manager.executeStorageCommand(request(revision, { targetId: first })), {
    code: 'conflict',
  });
  await assert.rejects(manager.executeStorageCommand(request(revision - 1)), { code: 'conflict' });
  const source = manager.getBackend(first);
  const target = manager.getBackend(second);
  const evidence = await copyStorage(source.migration, target.migration);
  await manager.requestPrimaryPublication({
    operationId: 'queue-second',
    sourceId: first,
    targetId: second,
    expectedRevision: revision,
    evidence,
  });
  await assert.rejects(manager.executeStorageCommand(request(revision + 1)), { code: 'conflict' });
  assert.equal(manager.getBackend(second), target);
  assert.equal((await manager.layout.read()).retiredStorages, undefined);
});

test('retry a close failure without exposing the retired handle or republishing the layout', async (t) => {
  let closes = 0;
  const { manager, open, revision } = await setup(t, (backend, id) =>
    id !== second
      ? backend
      : {
          ...backend,
          async close() {
            if (++closes === 1) throw new Error('Injected close failure');
            await backend.close();
          },
        },
  );
  const target = manager.getBackend(second);
  const identity = await target.migration.identify();
  await put(target.storage, 'retained');
  const command = request(revision);
  await assert.rejects(manager.executeStorageCommand(command), { code: 'unavailable' });
  assert.equal(closes, 1);
  assert.equal(manager.getBackend(second), undefined);
  assert.equal((await manager.layout.read()).retiredStorages[0].retiredRevision, revision + 1);
  const cleanup = request(revision + 1, { action: 'cleanup', operationId: 'cleanup-second' });
  await assert.rejects(manager.executeStorageCommand(cleanup), { code: 'conflict' });
  const { snapshot } = await manager.executeStorageCommand({ action: 'list' });
  assert.deepEqual(snapshot.instances.find(({ id }) => id === second).actions, []);
  await assert.rejects(manager.executeStorageCommand(request(revision, { targetId: first })), {
    code: 'conflict',
  });
  const retried = await manager.executeStorageCommand(command);
  assert.equal(closes, 2);
  assert.equal(retried.snapshot.configRevision, revision + 1);
  assert.deepEqual(retried.snapshot.instances.find(({ id }) => id === second).actions, ['cleanup']);
  assert.equal(readRecord(identity.location, 'retained'), JSON.stringify('retained'));
  await manager.close();
  const nonOwner = await open(false);
  await assert.rejects(nonOwner.executeStorageCommand(command), { code: 'forbidden' });
  assert.equal(nonOwner.getBackend(second), undefined);
  assert.equal(closes, 2);
});

test('refuse retirement while committed changes still need delivery to the target', async (t) => {
  let blocked = false;
  const { manager, revision } = await setup(t, (backend, id) =>
    id !== second
      ? backend
      : {
          ...backend,
          replication: {
            ...backend.replication,
            async apply(frame) {
              if (blocked) throw new Error('Injected delivery failure');
              return backend.replication.apply(frame);
            },
          },
        },
  );
  await manager.executeStorageCommand({
    action: 'migrate',
    operationId: 'enroll-second',
    targetId: second,
    expectedRevision: revision,
  });
  const caughtUpRevision = await waitForCatchUp(manager);
  const target = manager.getBackend(second);
  const identity = await target.migration.identify();
  blocked = true;
  await put(manager.storage, 'must-deliver');
  const command = request(caughtUpRevision);
  await assert.rejects(manager.executeStorageCommand(command), { code: 'conflict' });
  assert.equal((await manager.layout.read()).configRevision, caughtUpRevision);
  assert.equal(manager.getBackend(second), target);

  blocked = false;
  await waitForCatchUp(manager);
  const { snapshot } = await manager.executeStorageCommand(command);
  assert.equal(snapshot.configRevision, caughtUpRevision + 1);
  assert.deepEqual((await manager.layout.read()).replication.targets, []);
  assert.equal((await manager.layout.read()).replication.seeds?.[second], undefined);
  await put(manager.storage, 'after-retirement');
  assert.equal(readRecord(identity.location, 'must-deliver'), JSON.stringify('must-deliver'));
  assert.equal(readRecord(identity.location, 'after-retirement'), undefined);
});

test(
  'drain an accepted frame without accepting newer writes after the retirement fence',
  { timeout: 8000 },
  async (t) => {
    const applying = Promise.withResolvers();
    const release = Promise.withResolvers();
    const fence = Promise.withResolvers();
    const checkingReceipt = Promise.withResolvers();
    const releaseReceipt = Promise.withResolvers();
    let pauseDelivery = false;
    let pauseReceipt = false;
    const { manager, revision } = await setup(t, (backend, id) => ({
      ...backend,
      replication: {
        ...backend.replication,
        async state() {
          if (id === second && pauseReceipt) {
            checkingReceipt.resolve();
            await releaseReceipt.promise;
          }
          return backend.replication.state();
        },
        async apply(frame) {
          if (id === second && pauseDelivery) {
            applying.resolve();
            await release.promise;
          }
          return backend.replication.apply(frame);
        },
      },
    }));
    await manager.executeStorageCommand({
      action: 'migrate',
      operationId: 'enroll-second',
      targetId: second,
      expectedRevision: revision,
    });
    const caughtUpRevision = await waitForCatchUp(manager);
    const identity = await manager.getBackend(second).migration.identify();
    const withRetirement = manager.withStorageTargetRetirement.bind(manager);
    manager.withStorageTargetRetirement = (id, work) => {
      const retirement = withRetirement(id, work);
      fence.resolve();
      return retirement;
    };
    pauseDelivery = true;
    let retirement;
    try {
      await put(manager.storage, 'accepted-before-fence');
      await waitForSignal(applying.promise, 'Storage replica did not start applying the frame');
      retirement = manager.executeStorageCommand(request(caughtUpRevision));
      await waitForSignal(fence.promise, 'Retirement did not reach the replication fence');
      assert.ok((await manager.layout.read()).activeStorages.some(({ id }) => id === second));
      pauseReceipt = true;
      release.resolve();
      await waitForSignal(checkingReceipt.promise, 'Retirement did not read the replica receipt');
      await put(manager.storage, 'outside-retirement-fence');
    } finally {
      release.resolve();
      releaseReceipt.resolve();
    }
    await retirement;
    assert.equal(manager.getBackend(second), undefined);
    assert.equal(
      readRecord(identity.location, 'accepted-before-fence'),
      JSON.stringify('accepted-before-fence'),
    );
    assert.equal(readRecord(identity.location, 'outside-retirement-fence'), undefined);
  },
);
