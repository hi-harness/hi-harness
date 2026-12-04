import assert from 'node:assert/strict';
import { realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import { sqliteStoragePlugin } from '../../plugins/storage/sqlite/dist/index.js';
import { sqliteV1StoragePlugin } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const legacyFormat = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const upgradedFormat = { type: 'standard', format: 'sqlite', formatVersion: 2 };
const first = 'standard-sqlite-1-001';
const second = 'standard-sqlite-2-001';
const writeWindow = 24 * 60 * 60 * 1000;
const cleanupWindow = 72 * 60 * 60 * 1000;
const context = {
  scope: { tenantId: 'tenant', accountId: 'account', agentId: 'default' },
  principalId: 'account',
};

async function setup(t) {
  const dataRoot = await testDirectory('sqlite-v2-startup-');
  const registry = new StorageRegistry();
  for (const registration of [...sqliteV1StoragePlugin.create(), ...sqliteStoragePlugin.create()])
    registry.registerFormat(registration);
  async function open(storageStartupOperationId) {
    const manager = await StorageManager.open({
      dataRoot,
      registry,
      exclusive: true,
      supportsStorageStartup: true,
      initial: { ...legacyFormat, config: {} },
      storageStartupOperationId,
    });
    t.after(() => manager.close());
    return manager;
  }
  const manager = await open();
  return { manager, open, original: join(dataRoot, 'db', 'pa.sqlite') };
}

const create = {
  action: 'create',
  operationId: 'upgrade-to-v2',
  config: {},
  format: upgradedFormat,
  makePrimary: true,
  verifyData: true,
};

test('mirror writes to v1 for 24 hours and clean it 72 hours after retirement', async (t) => {
  const { manager, open, original } = await setup(t);
  await manager.storage.transaction(context, (tx) =>
    tx.put('conversation-control', {
      id: 'thread',
      expectedRevision: null,
      value: { state: 'ok' },
    }),
  );
  const listed = (await manager.executeStorageCommand({ action: 'list' })).snapshot;
  const v2 = listed.formats.find(({ formatVersion }) => formatVersion === 2);
  assert.equal(v2.makePrimaryRequired, true);
  assert.equal(v2.physicalCopyAvailable, undefined);
  const command = { ...create, expectedRevision: listed.configRevision };
  await assert.rejects(
    manager.executeStorageCommand({ ...command, makePrimary: false }),
    /Replacing storage requires making it primary/,
  );
  await assert.rejects(
    manager.executeStorageCommand({ ...command, copyMethod: 'physical' }),
    /Requested storage initialization is unsupported/,
  );
  const queued = await manager.executeStorageCommand(command);
  assert.equal(queued.storageStartupOperationId, command.operationId);
  assert.equal(queued.snapshot.primaryStorageId, first);
  assert.deepEqual(
    (await manager.layout.read()).activeStorages.map(({ id }) => id),
    [first],
  );
  await manager.close();

  const unselected = await open();
  assert.equal(unselected.snapshot().primaryStorageId, first);
  await unselected.close();
  const lowerBound = Date.now() + writeWindow;
  const upgraded = await open(command.operationId);
  const result = await upgraded.layout.read();
  assert.equal(result.primaryStorageId, second);
  assert.deepEqual(result.synchronousStorageIds, [first, second]);
  assert.equal(result.retiredStorages, undefined);
  const [schedule] = result.scheduledRetirements;
  assert.equal(schedule.targetId, first);
  assert.ok(schedule.retireAt >= lowerBound);
  assert.ok(schedule.cleanupProof);
  const get = (storage) =>
    storage.transaction(context, (tx) => tx.get('conversation-control', 'thread'));
  assert.deepEqual((await get(upgraded.storage)).value, { state: 'ok' });
  await upgraded.storage.transaction(context, (tx) =>
    tx.put('conversation-control', {
      id: 'thread',
      expectedRevision: 1,
      value: { state: 'mirrored' },
    }),
  );
  assert.deepEqual((await get(upgraded.getBackend(first).storage)).value, { state: 'mirrored' });
  const list = async (manager) =>
    (await manager.executeStorageCommand({ action: 'list' })).snapshot;
  const instance = (snapshot) => snapshot.instances.find(({ id }) => id === first);
  assert.deepEqual(instance(await list(upgraded)).lifecycle, {
    state: 'scheduled',
    retireAt: schedule.retireAt,
    writing: true,
    cleanupAt: schedule.retireAt + cleanupWindow,
  });
  const { snapshot: details } = await upgraded.executeStorageCommand({
    action: 'list',
    includeLocalDetails: true,
  });
  const usage = instance(details).local.usage;
  assert.equal(usage.databases, 1);
  assert.ok(usage.tables > 0 && usage.bytes >= (await stat(original)).size);
  const primaryUsage = details.instances.find(({ id }) => id === second).local.usage;
  assert.ok(primaryUsage.databases > 1 && primaryUsage.tables > usage.tables);
  assert.equal(
    (await upgraded.executeStorageCommand({ action: 'localDirectory', instanceId: first }))
      .directory,
    await realpath(dirname(original)),
  );
  await assert.rejects(
    upgraded.executeStorageCommand({ action: 'localDirectory', instanceId: 'missing' }),
    { code: 'not_found' },
  );
  assert.deepEqual(instance(await list(upgraded)).actions, []);
  await assert.rejects(
    upgraded.executeStorageCommand({
      action: 'requestPrimary',
      targetId: first,
      expectedRevision: result.configRevision,
      operationId: 'try-promote-legacy',
    }),
  );
  await upgraded.close();

  const reopened = await open();
  assert.deepEqual((await get(reopened.getBackend(first).storage)).value, { state: 'mirrored' });
  await reopened.close();

  const due = schedule.retireAt + 1;
  const clock = t.mock.method(Date, 'now', () => due);
  const afterRetirement = await open();
  const layout = await afterRetirement.layout.read();
  assert.deepEqual(layout.synchronousStorageIds, [second]);
  assert.deepEqual(layout.scheduledRetirements, []);
  assert.equal(afterRetirement.getBackend(first), undefined);
  const retired = layout.retiredStorages.find(({ id }) => id === first);
  const cleanupAt = due + cleanupWindow;
  assert.equal(retired.cleanupNotBefore, cleanupAt);
  assert.deepEqual(instance(await list(afterRetirement)).lifecycle, {
    state: 'retained',
    cleanupAt,
  });
  await assert.rejects(
    afterRetirement.executeStorageCommand({
      action: 'cleanup',
      targetId: first,
      expectedRevision: layout.configRevision,
      operationId: 'try-early-cleanup',
    }),
  );
  await assert.rejects(
    afterRetirement.executeStorageCommand({
      action: 'dismissCleaned',
      targetId: first,
      expectedRevision: layout.configRevision,
      operationId: 'try-dismiss-before-cleanup',
    }),
    { code: 'conflict' },
  );
  await stat(original);
  await afterRetirement.close();

  clock.mock.mockImplementation(() => cleanupAt + 1);
  const cleaned = await open();
  const completed = await list(cleaned);
  assert.deepEqual(instance(completed).lifecycle, { state: 'cleaned' });
  assert.deepEqual(instance(completed).actions, ['dismissCleaned']);
  assert.equal((await cleaned.layout.read()).cleanupOperations[0].state, 'done');
  await assert.rejects(stat(original), { code: 'ENOENT' });
  const dismiss = {
    action: 'dismissCleaned',
    targetId: first,
    expectedRevision: completed.configRevision,
    operationId: 'dismiss-v1',
  };
  const { snapshot: dismissed } = await cleaned.executeStorageCommand(dismiss);
  assert.equal(instance(dismissed), undefined);
  assert.deepEqual((await cleaned.executeStorageCommand(dismiss)).snapshot, dismissed);
  assert.equal((await cleaned.layout.read()).retiredStorages[0].id, first);
  await cleaned.close();

  const afterDismissal = await open();
  assert.equal(instance(await list(afterDismissal)), undefined);
  assert.deepEqual((await get(afterDismissal.storage)).value, { state: 'mirrored' });
});

test('retain v1 after a failed split copy and retry into a fresh v2 attempt', async (t) => {
  const { manager, open, original } = await setup(t);
  await manager.storage.transaction(context, (tx) =>
    tx.put('unmapped-test-data', { id: 'record', expectedRevision: null, value: 42 }),
  );
  await manager.executeStorageCommand({ ...create, expectedRevision: 1 });
  await manager.close();
  const failed = await open(create.operationId);
  const state = await failed.layout.read();
  assert.equal(state.primaryStorageId, first);
  assert.equal(state.storageCreations[0].state, 'failed');
  assert.equal(state.retiredStorages, undefined);
  assert.deepEqual(
    state.activeStorages.map(({ id }) => id),
    [first],
  );
  await stat(original);
  assert.equal(
    (await failed.storage.transaction(context, (tx) => tx.get('unmapped-test-data', 'record')))
      .value,
    42,
  );
  await failed.storage.transaction(context, (tx) => tx.delete('unmapped-test-data', 'record'));
  const retry = await failed.executeStorageCommand({
    action: 'retryCreate',
    targetId: second,
    operationId: create.operationId,
    expectedRevision: state.configRevision,
  });
  assert.equal(retry.storageStartupOperationId, create.operationId);
  await failed.close();
  const upgraded = await open(create.operationId);
  assert.equal(upgraded.snapshot().primaryStorageId, second);
  await stat(original);
});

test('require a sole standard source before offering or accepting the split upgrade', async (t) => {
  const { manager, open } = await setup(t);
  await manager.executeStorageCommand({
    action: 'create',
    operationId: 'create-second-v1',
    format: legacyFormat,
    expectedRevision: 1,
    config: {},
  });
  await manager.close();
  const multi = await open('create-second-v1');
  const { snapshot } = await multi.executeStorageCommand({ action: 'list' });
  assert.equal(snapshot.instances.length, 2);
  assert.ok(snapshot.formats.every(({ formatVersion }) => formatVersion !== 2));
  await assert.rejects(
    multi.executeStorageCommand({ ...create, expectedRevision: snapshot.configRevision }),
    /Replacing storage requires making it primary with one active standard instance/,
  );
  assert.equal((await multi.layout.read()).synchronousStorageIds.length, 2);
});
