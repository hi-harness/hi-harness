import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import { sqliteStoragePlugin } from '../../plugins/storage/sqlite/dist/index.js';
import { sqliteV1StoragePlugin } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const format = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const auxiliaryFormat = { type: 'auxiliary', format: 'selected-records', formatVersion: 1 };
const context = {
  scope: { tenantId: 'storage', accountId: 'test', agentId: 'agent' },
  principalId: 'principal',
};
const collection = 'replication-fixture';

async function install(t, configure) {
  const dataRoot = await testDirectory('online-storage-control-');
  const registry = new StorageRegistry();
  for (const registration of [...sqliteV1StoragePlugin.create(), ...sqliteStoragePlugin.create()])
    registry.registerFormat(configure?.sqlite?.(registration) ?? registration);
  if (configure?.auxiliary) registry.registerFormat(configure.auxiliary);
  async function open(supportsStorageStartup = false, storageStartupOperationId) {
    const manager = await StorageManager.open({
      dataRoot,
      registry,
      exclusive: true,
      supportsStorageStartup,
      storageStartupOperationId,
      initial: { ...format, config: {} },
    });
    t.after(() => manager.close());
    return manager;
  }
  return open;
}

async function until(read, condition) {
  for (let index = 0; index < 120; index++) {
    const value = await read();
    if (condition(value)) return value;
    await delay(50);
  }
  assert.fail('Storage state did not advance before the test deadline');
}

function list(manager) {
  return manager.executeStorageCommand({ action: 'list' }).then(({ snapshot }) => snapshot);
}

async function action(manager, command) {
  return manager.executeStorageCommand({
    ...command,
    expectedRevision: (await list(manager)).configRevision,
  });
}

function instance(manager, id) {
  return list(manager).then(({ instances }) => instances.find((item) => item.id === id));
}

function put(manager, id, value, expectedRevision = null, namespace = collection) {
  return manager.storage.transaction(context, (transaction) =>
    transaction.put(namespace, { id, expectedRevision, value }),
  );
}

function get(manager, id) {
  return manager.storage.transaction(context, (transaction) => transaction.get(collection, id));
}

test('managed SQLite instances catch up online and switch both ways at exclusive startup', async (t) => {
  let activationFailure = true;
  const open = await install(t, {
    sqlite(registration) {
      return {
        ...registration,
        async provisionManaged(config, openContext) {
          const backend = await registration.provisionManaged(config, openContext);
          if (!openContext.instanceId.endsWith('-002')) return backend;
          return {
            ...backend,
            replication: {
              ...backend.replication,
              async activate(input) {
                if (activationFailure && input.role === 'follower') {
                  activationFailure = false;
                  throw new Error('Fixture interrupted activation after snapshot restore');
                }
                return backend.replication.activate(input);
              },
            },
          };
        },
      };
    },
  });
  let manager = await open();
  const initial = await list(manager);
  const first = initial.primaryStorageId;
  await put(manager, 'before-seed', { revision: 'original' });
  await assert.rejects(
    action(manager, {
      action: 'create',
      operationId: 'unsafe-path',
      format,
      config: { databasePath: '/private/fixture.sqlite' },
    }),
    { code: 'invalid_request' },
  );
  const create = {
    action: 'create',
    operationId: 'create-second',
    expectedRevision: initial.configRevision,
    format,
    config: {},
  };
  const created = await manager.executeStorageCommand(create);
  const second = created.snapshot.instances.find(({ id }) => id !== first).id;
  assert.deepEqual((await manager.executeStorageCommand(create)).snapshot, created.snapshot);
  await assert.rejects(manager.executeStorageCommand({ ...create, operationId: 'stale-create' }), {
    code: 'conflict',
  });
  const enroll = await action(manager, {
    action: 'migrate',
    targetId: second,
    operationId: 'seed-second',
  });
  assert.equal(enroll.snapshot.primaryStorageId, first);
  await until(
    () => instance(manager, second),
    (entry) => entry.progress === 'failed',
  );
  await put(manager, 'after-restored-baseline', { revision: 'new source change' });
  await manager.close();
  manager = await open();
  await until(
    () => instance(manager, second),
    (entry) => entry.actions.includes('requestPrimary'),
  );

  const switchToSecond = await action(manager, {
    action: 'requestPrimary',
    targetId: second,
    operationId: 'to-second',
  });
  assert.equal(switchToSecond.restartRequired, true);
  assert.equal(switchToSecond.snapshot.primaryStorageId, first);
  await put(manager, 'before-restart', { value: 'last on first' });
  await manager.close();
  manager = await open();
  assert.equal((await list(manager)).primaryStorageId, second);
  assert.equal((await get(manager, 'before-restart')).value.value, 'last on first');
  assert.equal((await get(manager, 'after-restored-baseline')).value.revision, 'new source change');
  const original = await get(manager, 'before-seed');
  await manager.storage.transaction(context, (transaction) =>
    transaction.delete(collection, 'before-seed', original.revision),
  );
  await put(manager, 'on-second', { value: 2 });
  await until(
    () => instance(manager, first),
    (entry) => entry.actions.includes('requestPrimary'),
  );
  await action(manager, {
    action: 'requestPrimary',
    targetId: first,
    operationId: 'back-to-first',
  });
  await manager.close();
  manager = await open();
  assert.equal((await list(manager)).primaryStorageId, first);
  assert.equal((await get(manager, 'on-second')).value.value, 2);
  assert.equal(await get(manager, 'before-seed'), null);
  assert.equal((await list(manager)).publication.state, 'committed');
});

async function enrollSqlite(manager, operation) {
  const before = await list(manager);
  const { snapshot } = await action(manager, {
    action: 'create',
    operationId: `create-${operation}`,
    format,
    config: {},
  });
  const targetId = snapshot.instances.find(
    ({ id }) => !before.instances.some((item) => item.id === id),
  ).id;
  await action(manager, { action: 'migrate', targetId, operationId: `seed-${operation}` });
  await until(
    () => instance(manager, targetId),
    (entry) => entry.progress === 'caught_up',
  );
  return targetId;
}

test('an offline SQLite follower rebaselines across epochs and can become primary', async (t) => {
  let offline = false;
  let interruptAfterRestore = true;
  const open = await install(t, {
    sqlite(registration) {
      return {
        ...registration,
        async create(config, openContext) {
          if (!openContext.instanceId.endsWith('-003'))
            return registration.create(config, openContext);
          if (offline) throw new Error('Fixture third instance is offline');
          const backend = await registration.create(config, openContext);
          return {
            ...backend,
            migration: {
              ...backend.migration,
              async rebaseline(snapshot, proof) {
                const restored = await backend.migration.rebaseline(snapshot, proof);
                if (interruptAfterRestore) {
                  interruptAfterRestore = false;
                  throw new Error('Fixture interrupted after the atomic restore committed');
                }
                return restored;
              },
            },
          };
        },
      };
    },
  });
  let manager = await open();
  await put(manager, 'on-original-primary', { primary: 'A' });
  const second = await enrollSqlite(manager, 'second');
  const third = await enrollSqlite(manager, 'third');
  const oldPoint = (await manager.getBackend(third).replication.state()).point;
  await action(manager, {
    action: 'requestPrimary',
    targetId: second,
    operationId: 'promote-second',
  });
  offline = true;
  await manager.close();
  manager = await open();
  assert.equal((await list(manager)).primaryStorageId, second);
  assert.equal((await instance(manager, third)).state, 'failed');
  await put(manager, 'on-new-primary', { primary: 'B' });
  const newHead = (await manager.getBackend(second).replication.state()).point;
  assert.notEqual(oldPoint.epoch, newHead.epoch);
  await manager.close();

  offline = false;
  manager = await open();
  await until(
    () => instance(manager, third),
    (entry) => entry.progress === 'failed',
  );
  assert.equal(interruptAfterRestore, false);
  assert.deepEqual((await manager.getBackend(third).replication.state()).point, newHead);
  await manager.close();
  manager = await open();
  await put(manager, 'after-new-baseline', { primary: 'B' });
  await until(
    () => instance(manager, third),
    (entry) => entry.actions.includes('requestPrimary'),
  );
  await until(
    () => manager.getBackend(second).replication.state(),
    ({ retainedAfter, point }) =>
      retainedAfter === point.sequence && retainedAfter > newHead.sequence,
  );
  await action(manager, {
    action: 'requestPrimary',
    targetId: third,
    operationId: 'promote-third',
  });
  await manager.close();
  manager = await open();
  assert.equal((await list(manager)).primaryStorageId, third);
  for (const [id, primary] of [
    ['on-original-primary', 'A'],
    ['on-new-primary', 'B'],
    ['after-new-baseline', 'B'],
  ])
    assert.deepEqual((await get(manager, id)).value, { primary });
});

test('an unavailable follower with a pending baseline can be retired without overwriting its replacement', async (t) => {
  let offline = false;
  const open = await install(t, {
    sqlite(registration) {
      return {
        ...registration,
        async create(config, openContext) {
          if (!openContext.instanceId.endsWith('-003'))
            return registration.create(config, openContext);
          if (offline) throw new Error('Fixture third instance is offline');
          const backend = await registration.create(config, openContext);
          return {
            ...backend,
            migration: {
              ...backend.migration,
              async rebaseline() {
                throw new Error('Fixture interrupted after the baseline intent committed');
              },
            },
          };
        },
      };
    },
  });
  let manager = await open();
  const second = await enrollSqlite(manager, 'second');
  const third = await enrollSqlite(manager, 'third');
  const { location } = await manager.getBackend(third).migration.identify();
  await action(manager, {
    action: 'requestPrimary',
    targetId: second,
    operationId: 'promote-second',
  });
  offline = true;
  await manager.close();
  manager = await open();
  assert.equal((await list(manager)).primaryStorageId, second);
  await manager.close();
  offline = false;
  manager = await open();
  await until(
    () => instance(manager, third),
    (entry) => entry.progress === 'failed',
  );
  assert.ok((await manager.layout.read()).replication.seeds[third].previousPoint);
  await manager.close();
  await rename(location, `${location}.original`);
  const original = await readFile(`${location}.original`);
  const replacement = new DatabaseSync(location);
  replacement.exec("CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES('preserve')");
  replacement.close();
  const bytes = await readFile(location);

  manager = await open();
  assert.equal((await list(manager)).primaryStorageId, second);
  assert.equal(manager.getBackend(third), undefined);
  assert.deepEqual((await instance(manager, third)).actions, ['retire']);
  await put(manager, 'preserved-on-new-primary', { primary: 'B' });
  await action(manager, { action: 'retire', targetId: third, operationId: 'retire-missing-third' });
  assert.equal((await instance(manager, third)).state, 'retired');
  assert.deepEqual((await instance(manager, third)).actions, []);
  assert.deepEqual(await readFile(location), bytes);
  assert.deepEqual(await readFile(`${location}.original`), original);
});

test('preserve an old follower ahead of the sealed cutover boundary', async (t) => {
  const open = await install(t);
  let manager = await open();
  const first = (await list(manager)).primaryStorageId;
  await put(manager, 'before-rollback', { preserve: true });
  const second = await enrollSqlite(manager, 'second');
  const third = await enrollSqlite(manager, 'third');
  const initialPoint = (await manager.getBackend(first).replication.state()).point;
  const [source, target, witness] = await Promise.all(
    [first, second, third].map((id) => manager.getBackend(id).migration.identify()),
  );
  await manager.close();
  const [sourceImage, targetImage] = await Promise.all([
    readFile(source.location),
    readFile(target.location),
  ]);

  manager = await open();
  await put(manager, 'only-on-ahead-follower', { preserve: true });
  await until(
    () => instance(manager, third),
    (entry) => entry.progress === 'caught_up',
  );
  const ahead = (await manager.getBackend(third).replication.state()).point;
  assert.equal(ahead.epoch, initialPoint.epoch);
  assert.ok(ahead.sequence > initialPoint.sequence);
  await manager.close();

  // Restore A and B in place, retaining their registered file identities and C's later commit.
  await Promise.all([
    writeFile(source.location, sourceImage),
    writeFile(target.location, targetImage),
  ]);
  manager = await open();
  await until(
    () => instance(manager, second),
    (entry) => entry.actions.includes('requestPrimary'),
  );
  await action(manager, {
    action: 'requestPrimary',
    targetId: second,
    operationId: 'switch-after-rollback',
  });
  await manager.close();
  manager = await open();
  assert.equal((await list(manager)).primaryStorageId, second);
  const layout = await manager.layout.read();
  assert.deepEqual(layout.publications.at(-1).closedEpoch, {
    head: initialPoint,
    nextEpoch: layout.replication.epoch,
    missedFollowers: [third],
  });
  await until(
    () => instance(manager, third),
    (entry) => entry.progress === 'failed',
  );
  assert.deepEqual((await manager.getBackend(third).replication.state()).point, ahead);
  assert.equal((await manager.layout.read()).replication.seeds?.[third], undefined);
  assert.equal(await get(manager, 'only-on-ahead-follower'), null);
  await action(manager, {
    action: 'retire',
    targetId: third,
    operationId: 'preserve-ahead-follower',
  });
  assert.equal((await instance(manager, third)).state, 'retired');
  assert.deepEqual((await instance(manager, third)).actions, []);
  const database = new DatabaseSync(witness.location, { readOnly: true });
  try {
    const row = database
      .prepare('SELECT value FROM records WHERE collection=? AND id=?')
      .get(collection, 'only-on-ahead-follower');
    assert.deepEqual(JSON.parse(row.value), { preserve: true });
  } finally {
    database.close();
  }
});

test('rebaseline a follower that missed successive sealed epochs', async (t) => {
  let offline = false;
  const open = await install(t, {
    sqlite(registration) {
      return {
        ...registration,
        async create(config, openContext) {
          if (offline && openContext.instanceId.endsWith('-003'))
            throw new Error('Fixture third instance is offline');
          return registration.create(config, openContext);
        },
      };
    },
  });
  let manager = await open();
  const first = (await list(manager)).primaryStorageId;
  const second = await enrollSqlite(manager, 'second');
  const third = await enrollSqlite(manager, 'third');
  const original = (await manager.getBackend(third).replication.state()).point;
  offline = true;
  for (const targetId of [second, first]) {
    await until(
      () => instance(manager, targetId),
      (entry) => entry.actions.includes('requestPrimary'),
    );
    await action(manager, {
      action: 'requestPrimary',
      targetId,
      operationId: `switch-to-${targetId}`,
    });
    await manager.close();
    manager = await open();
    assert.equal((await list(manager)).primaryStorageId, targetId);
  }
  const layout = await manager.layout.read();
  assert.notEqual(layout.replication.transition.previous.epoch, original.epoch);
  assert.equal(layout.publications[0].closedEpoch.head.epoch, original.epoch);
  await put(manager, 'after-two-switches', { present: true });
  await manager.close();
  offline = false;
  manager = await open();
  await until(
    () => instance(manager, third),
    (entry) => entry.progress === 'caught_up',
  );
  const followed = await manager
    .getBackend(third)
    .storage.transaction(context, (transaction) =>
      transaction.get(collection, 'after-two-switches'),
    );
  assert.deepEqual(followed.value, { present: true });
});

test('the journal prunes after the last target retires and a future target takes a fresh baseline', async (t) => {
  const open = await install(t);
  let manager = await open();
  const primary = (await list(manager)).primaryStorageId;
  const target = await enrollSqlite(manager, 'first-target');
  await action(manager, { action: 'retire', targetId: target, operationId: 'retire-last' });
  await put(manager, 'while-idle', { keep: true });
  await until(
    () => manager.getBackend(primary).replication.state(),
    ({ retainedAfter, point }) => retainedAfter === point.sequence && retainedAfter > 0,
  );
  await manager.close();
  manager = await open();
  for (let index = 0; index < 8; index++)
    await put(manager, `after-idle-restart-${index}`, { keep: true });
  await until(
    () => manager.getBackend(primary).replication.state(),
    ({ retainedAfter, point }) => retainedAfter === point.sequence && retainedAfter >= 9,
  );
  const next = await enrollSqlite(manager, 'new-target');
  const followed = await manager
    .getBackend(next)
    .storage.transaction(context, (transaction) =>
      transaction.get(collection, 'after-idle-restart-7'),
    );
  assert.deepEqual(followed.value, { keep: true });
});

test('auxiliary selection and retry stay independent of standard replication', async (t) => {
  let receipt = null;
  let rejectLive = true;
  let attempts = 0;
  const received = new Map();
  const delivery = {
    async state() {
      return receipt;
    },
    datasets() {
      return ['records'];
    },
    accepts(_dataset, row) {
      return row.collection === collection;
    },
    async baseline(point, datasets, batches) {
      assert.deepEqual(datasets, ['records']);
      received.clear();
      for await (const { dataset, rows } of batches) {
        assert.equal(dataset, 'records');
        for (const row of rows) received.set(row.id, JSON.parse(row.value));
      }
      return (receipt = point);
    },
    async apply(point, changes) {
      attempts++;
      if (rejectLive) throw new Error('Fixture auxiliary is temporarily offline');
      for (const change of changes) {
        assert.equal(change.dataset, 'records');
        if (change.before) received.delete(change.before.id);
        if (change.after) received.set(change.after.id, JSON.parse(change.after.value));
      }
      return (receipt = point);
    },
  };
  const open = await install(t, {
    auxiliary: {
      ...auxiliaryFormat,
      formatComment: 'Test projection destination',
      configSchema: { definition: {}, parse: () => ({}) },
      managedConfigSchema: { definition: { type: 'object', properties: {} }, parse: () => ({}) },
      async create() {
        return { storage: {}, auxiliary: delivery, async close() {} };
      },
    },
  });
  const manager = await open();
  await put(manager, 'selected-baseline', { visible: true });
  await put(manager, 'ignored-baseline', { private: true }, null, 'ignored');
  await action(manager, {
    action: 'create',
    operationId: 'create-aux',
    format: auxiliaryFormat,
    config: {},
  });
  await action(manager, { action: 'create', operationId: 'create-replica', format, config: {} });
  const { instances, primaryStorageId } = await list(manager);
  const auxiliary = instances.find(({ type }) => type === 'auxiliary').id;
  const replica = instances.find(
    ({ id, type }) => type === 'standard' && id !== primaryStorageId,
  ).id;
  await action(manager, { action: 'migrate', targetId: auxiliary, operationId: 'seed-aux' });
  await action(manager, { action: 'migrate', targetId: replica, operationId: 'seed-replica' });
  await until(
    () => instance(manager, auxiliary),
    (entry) => entry.progress === 'caught_up',
  );
  assert.deepEqual([...received.keys()], ['selected-baseline']);
  await put(manager, 'selected-live', { visible: true });
  await put(manager, 'ignored-live', { private: true }, null, 'ignored');
  await until(
    () => instance(manager, auxiliary),
    (entry) => entry.progress === 'failed',
  );
  await until(
    () => instance(manager, replica),
    (entry) => entry.progress === 'caught_up',
  );
  assert.ok(attempts > 0);
  assert.deepEqual([...received.keys()], ['selected-baseline']);
  rejectLive = false;
  await until(
    () => instance(manager, auxiliary),
    (entry) => entry.progress === 'caught_up',
  );
  assert.deepEqual([...received.keys()], ['selected-baseline', 'selected-live']);
  assert.equal((await instance(manager, auxiliary)).actions.includes('requestPrimary'), false);

  await manager.close();
  const reopened = await open(true);
  const layout = await reopened.layout.read();
  assert.deepEqual(layout.replication.targets, [auxiliary, replica]);
  assert.equal(layout.synchronousStorageIds, undefined);
  assert.equal(
    (await list(reopened)).formats.some(({ type }) => type === 'standard'),
    false,
  );
  await assert.rejects(
    action(reopened, {
      action: 'create',
      operationId: 'create-while-mixed',
      format,
      config: {},
    }),
    { code: 'invalid_request' },
  );
  await put(reopened, 'selected-after-restart', { visible: true });
  await until(
    () => instance(reopened, auxiliary),
    (entry) => entry.progress === 'caught_up' && received.has('selected-after-restart'),
  );
  await until(
    () => instance(reopened, replica),
    (entry) => entry.progress === 'caught_up',
  );
  assert.deepEqual(received.get('selected-after-restart'), { visible: true });
  assert.ok((await instance(reopened, replica)).actions.includes('requestPrimary'));

  await action(reopened, {
    action: 'retire',
    operationId: 'retire-legacy-standard',
    targetId: replica,
  });
  const standard = (await list(reopened)).formats.find(({ type }) => type === 'standard');
  assert.equal(standard.makePrimaryAvailable, false);
  await assert.rejects(
    action(reopened, {
      action: 'create',
      operationId: 'create-and-switch-while-auxiliary',
      format,
      config: {},
      makePrimary: true,
    }),
    { code: 'invalid_request' },
  );
  const { storageStartupOperationId } = await action(reopened, {
    action: 'create',
    operationId: 'create-synchronous-with-auxiliary',
    format,
    config: {},
  });
  assert.equal(storageStartupOperationId, 'create-synchronous-with-auxiliary');
  await reopened.close();
  const both = await open(true, storageStartupOperationId);
  const bothLayout = await both.layout.read();
  const synchronous = bothLayout.synchronousStorageIds.find((id) => id !== primaryStorageId);
  assert.equal(bothLayout.primaryStorageId, primaryStorageId);
  assert.deepEqual(bothLayout.replication.targets, [auxiliary]);
  assert.equal((await instance(both, synchronous)).actions.includes('requestPrimary'), false);
  await put(both, 'selected-with-synchronous-peer', { visible: true });
  await until(
    () => instance(both, auxiliary),
    (entry) => entry.progress === 'caught_up' && received.has('selected-with-synchronous-peer'),
  );
  assert.deepEqual(
    (
      await both
        .getBackend(synchronous)
        .storage.transaction(context, (tx) => tx.get(collection, 'selected-with-synchronous-peer'))
    ).value,
    { visible: true },
  );
});

test('recover a reserved managed instance after its file was created but before its receipt', async (t) => {
  let interrupt = true;
  const open = await install(t, {
    sqlite(registration) {
      return {
        ...registration,
        async provisionManaged(config, openContext) {
          const backend = await registration.provisionManaged(config, openContext);
          if (interrupt && openContext.instanceId.endsWith('-002')) {
            interrupt = false;
            await backend.close();
            throw new Error('Fixture interrupted creation after opening the SQLite file');
          }
          return backend;
        },
      };
    },
  });
  let manager = await open();
  const { configRevision, primaryStorageId } = await list(manager);
  const command = {
    action: 'create',
    operationId: 'create-retry',
    expectedRevision: configRevision,
    format,
    config: {},
  };
  await assert.rejects(manager.executeStorageCommand(command), { code: 'unavailable' });
  const pending = (await list(manager)).instances.find(({ id }) => id !== primaryStorageId);
  assert.equal(pending.state, 'pending');
  await manager.close();
  manager = await open();
  const { snapshot } = await manager.executeStorageCommand(command);
  assert.equal(snapshot.primaryStorageId, primaryStorageId);
  assert.deepEqual(
    snapshot.instances
      .filter(({ id }) => id !== primaryStorageId)
      .map(({ id, state }) => ({ id, state })),
    [{ id: pending.id, state: 'ready' }],
  );
});
