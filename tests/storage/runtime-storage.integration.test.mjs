import assert from 'node:assert/strict';
import { readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { startRuntimeService, readConfig } from '../../apps/runtime-service/dist/index.js';
import { openRuntimeStorage } from '../../apps/runtime-service/dist/bootstrap/storage.js';
import {
  createPluginRegistry,
  loadInstalledPlugins,
} from '../../packages/plugin-sdk/dist/index.js';
import { StorageManager, StorageRegistry } from '../../packages/storage/dist/manager.js';
import {
  openSqliteStorage,
  sqliteV1StoragePlugin,
} from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const installedCatalog = process.env.HH_PLUGIN_CATALOG;
const sqliteId = 'sqlite-storage';
const context = {
  scope: { tenantId: 'default', accountId: 'user', agentId: 'default' },
  principalId: 'user',
  requestId: 'runtime-storage-test',
  traceId: 'runtime-storage-test',
};

const load = (catalog) => loadInstalledPlugins(catalog, import.meta.resolve);
function fixturePlugin(entry) {
  return { ...entry, module: resolve(dirname(installedCatalog), entry.module) };
}

async function catalogEntry(id) {
  const { plugins } = JSON.parse(await readFile(installedCatalog, 'utf8'));
  return fixturePlugin(plugins.find(({ manifest }) => manifest.id === id));
}

async function writeCatalog(root, plugins) {
  const filename = join(root, 'plugins.json');
  await writeFile(filename, JSON.stringify({ version: 1, plugins }));
  return filename;
}

test('an explicit legacy catalog preserves the old file and artifact root while booting v2', async (t) => {
  const directory = await testDirectory('legacy-catalog-');
  const dataRoot = join(directory, 'runtime-data');
  const legacyRoot = join(directory, 'legacy-artifacts');
  const databasePath = join(legacyRoot, 'db', 'existing.sqlite');
  const token = 'runtime-storage-fixture-token';
  const catalog = await writeCatalog(directory, [await catalogEntry('local')]);
  const previous = await openSqliteStorage(databasePath);
  await previous.transaction(context, (tx) =>
    tx.put('legacy-fixture', { id: 'existing', expectedRevision: null, value: 'old record' }),
  );
  await previous.close();

  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      accounts: [{ tenantId: context.scope.tenantId, accountId: context.scope.accountId, token }],
      storage: { dataRoot },
      agent: { config: { workspaceRoot: join(directory, 'agents') } },
      gateway: { port: 0 },
      databasePath,
      pluginCatalog: catalog,
    },
  );

  let service;
  const previousEnvironment = process.env.HH_PLUGIN_CATALOG;
  delete process.env.HH_PLUGIN_CATALOG;
  try {
    service = await startRuntimeService(config);
    assert.notEqual(service.storage.databasePath, await realpath(databasePath));
    const layout = JSON.parse(await readFile(join(dataRoot, 'db.json'), 'utf8'));
    assert.equal(layout.primaryStorageId, 'standard-sqlite-2-001');
    assert.deepEqual(layout.synchronousStorageIds, [layout.primaryStorageId]);
    const request = async (path, body) => {
      const response = await fetch(service.url + path, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const value = await response.json();
      assert.equal(response.status, 200, JSON.stringify(value));
      return value;
    };
    const goal = await request('/v1/goals', {
      title: 'Goal under the existing artifact root',
      description: 'A custom database path retains its artifact directories.',
    });
    assert.ok((await request('/v1/goals')).items.some(({ goalId }) => goalId === goal.goalId));
    await t.waitFor(async () =>
      assert.match(
        await readFile(join(legacyRoot, 'goals', goal.goalId, 'goal.md'), 'utf8'),
        /existing artifact root/,
      ),
    );
    await assert.rejects(stat(join(dataRoot, 'goals', goal.goalId)), { code: 'ENOENT' });
    assert.deepEqual(
      JSON.parse(await readFile(join(dataRoot, 'db.json'), 'utf8')).activeStorages.find(
        ({ formatVersion }) => formatVersion === 1,
      ).config,
      { databasePath },
    );
  } finally {
    try {
      await service?.stop();
    } finally {
      if (previousEnvironment === undefined) delete process.env.HH_PLUGIN_CATALOG;
      else process.env.HH_PLUGIN_CATALOG = previousEnvironment;
    }
  }
  const reopened = await openSqliteStorage(databasePath);
  t.after(() => reopened.close());
  assert.equal(
    (await reopened.transaction(context, (tx) => tx.get('legacy-fixture', 'existing'))).value,
    'old record',
  );
});

test('a legacy catalog selected from the environment still uses the packaged SQLite factory', async () => {
  const directory = await testDirectory('legacy-environment-catalog-');
  const dataRoot = join(directory, 'runtime-data');
  const catalog = await writeCatalog(directory, [await catalogEntry('local')]);
  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      storage: { dataRoot },
      agent: { config: { workspaceRoot: join(directory, 'agents') } },
      gateway: { port: 0 },
    },
  );
  const previousEnvironment = process.env.HH_PLUGIN_CATALOG;
  process.env.HH_PLUGIN_CATALOG = catalog;
  let service;
  try {
    service = await startRuntimeService(config);
    const layout = JSON.parse(await readFile(join(dataRoot, 'db.json'), 'utf8'));
    assert.equal(layout.primaryStorageId, 'standard-sqlite-2-001');
    assert.equal(layout.managedInstances[layout.primaryStorageId].ready, true);
    await assert.rejects(stat(join(dataRoot, 'db', 'pa.sqlite')), { code: 'ENOENT' });
  } finally {
    try {
      await service?.stop();
    } finally {
      if (previousEnvironment === undefined) delete process.env.HH_PLUGIN_CATALOG;
      else process.env.HH_PLUGIN_CATALOG = previousEnvironment;
    }
  }
});

test('a v1 profile and its records remain portable when using the v1 format explicitly', async (t) => {
  const directory = await testDirectory('portable-legacy-storage-');
  const original = join(directory, 'original');
  const moved = join(directory, 'moved');
  const registry = new StorageRegistry();
  const [legacy] = sqliteV1StoragePlugin.create();
  registry.registerFormat(legacy);
  const open = (dataRoot) =>
    StorageManager.open({
      dataRoot,
      registry,
      exclusive: true,
      initial: { type: 'standard', format: 'sqlite', formatVersion: 1, config: {} },
    });
  const first = await open(original);
  t.after(() => first.close());
  await first.storage.transaction(context, (tx) =>
    tx.put('legacy-fixture', { id: 'portable', expectedRevision: null, value: 'follow the root' }),
  );
  assert.deepEqual((await first.layout.read()).activeStorages[0].config, {});
  await first.close();
  await rename(original, moved);
  const second = await open(moved);
  t.after(() => second.close());
  assert.equal(second.storage.databasePath, await realpath(join(moved, 'db', 'pa.sqlite')));
  assert.equal(
    (await second.storage.transaction(context, (tx) => tx.get('legacy-fixture', 'portable'))).value,
    'follow the root',
  );
  await assert.rejects(stat(original), { code: 'ENOENT' });
});

test('the default v2 layout reopens its records and refuses a relocated owned profile', async (t) => {
  const directory = await testDirectory('portable-storage-');
  const original = join(directory, 'original');
  const moved = join(directory, 'moved');
  const plugins = await load(installedCatalog);
  const first = await openRuntimeStorage(plugins, {
    dataRoot: original,
    databasePath: join(original, 'db', 'pa.sqlite'),
    exclusive: true,
  });
  t.after(() => first.manager.close());
  await first.storage.transaction(context, (tx) =>
    tx.put(
      'conversation-control',
      {
        id: 'portable',
        expectedRevision: null,
        value: 'follow the root',
      },
      'conversations',
    ),
  );
  assert.deepEqual((await first.manager.layout.read()).activeStorages[0].config, {});
  await first.manager.close();
  const second = await openRuntimeStorage(plugins, { dataRoot: original, exclusive: true });
  t.after(() => second.manager.close());
  assert.equal(second.storage.databasePath, first.storage.databasePath);
  assert.equal(
    (
      await second.storage.transaction(context, (tx) =>
        tx.get('conversation-control', 'portable', 'conversations'),
      )
    ).value,
    'follow the root',
  );
  await second.manager.close();
  await rename(original, moved);
  await assert.rejects(
    openRuntimeStorage(plugins, { dataRoot: moved, exclusive: true }),
    /Storage instance standard-sqlite-2-001: open_failed/,
  );
  assert.equal(
    JSON.parse(await readFile(join(moved, 'db.json'), 'utf8')).primaryStorageId,
    'standard-sqlite-2-001',
  );
});

test('optional storage failures are visible, and disabled providers never load or route', async (t) => {
  const directory = await testDirectory('storage-plugin-policy-');
  const disabledId = 'disabled-provider';
  const manifest = (id) => ({
    id,
    kind: 'storage',
    version: '1',
    contractVersion: 1,
    implementation: 'implemented',
  });
  const broken = join(directory, 'broken.mjs');
  await writeFile(
    broken,
    'export const format = { manifest: ' +
      JSON.stringify(manifest('broken-provider')) +
      ', create() { throw Error("Optional provider unavailable"); } };',
  );
  const validRegistration = `{
    type: 'standard', format: 'sqlite', formatVersion: 2, formatComment: 'Test duplicate',
    configSchema: { definition: { type: 'object' }, parse(value) { return value; } },
    create() { throw Error('Unexpected backend open'); }
  }`;
  const invalid = join(directory, 'invalid.mjs');
  await writeFile(
    invalid,
    `
    export const format = {
      manifest: ${JSON.stringify(manifest('invalid-provider'))},
      create() { return [${validRegistration}, { type: 'standard', format: 'invalid', formatVersion: 1 }]; }
    };
  `,
  );
  const disabled = join(directory, 'disabled.mjs');
  await writeFile(
    disabled,
    'globalThis.hhDisabledStorageModuleWasImported = true; throw Error("Disabled provider imported");',
  );
  const catalog = await writeCatalog(directory, [
    await catalogEntry(sqliteId),
    {
      manifest: manifest('missing-provider'),
      module: join(directory, 'missing.mjs'),
      export: 'format',
    },
    { manifest: manifest('broken-provider'), module: broken, export: 'format' },
    { manifest: manifest('invalid-provider'), module: invalid, export: 'format' },
    { manifest: manifest(disabledId), module: disabled, export: 'format' },
  ]);
  const dataRoot = join(directory, 'data');
  const pluginRegistry = createPluginRegistry({ [disabledId]: { enabled: false } });
  const installation = await load(catalog);
  const live = await openRuntimeStorage(installation, { dataRoot }, pluginRegistry);
  t.after(() => live.manager.close());
  assert.equal(live.manager.snapshot().primaryStorageId, 'standard-sqlite-2-001');
  const statuses = Object.fromEntries(
    pluginRegistry.list().map((entry) => [entry.manifest.id, entry]),
  );
  assert.equal(statuses['missing-provider'].installation.state, 'error');
  assert.equal(statuses['broken-provider'].installation.state, 'error');
  assert.equal(statuses['invalid-provider'].installation.state, 'error');
  assert.equal(statuses[disabledId].enabledByConfiguration, false);
  assert.equal(statuses[disabledId].installation.state, 'unloaded');
  assert.equal(globalThis.hhDisabledStorageModuleWasImported, undefined);
  await live.manager.close();

  const duplicate = join(directory, 'duplicate.mjs');
  await writeFile(
    duplicate,
    `
    export const format = {
      manifest: ${JSON.stringify(manifest('duplicate-provider'))},
      create() { return [${validRegistration}]; }
    };
  `,
  );
  const duplicateCatalog = await writeCatalog(directory, [
    await catalogEntry(sqliteId),
    { manifest: manifest('duplicate-provider'), module: duplicate, export: 'format' },
  ]);
  await assert.rejects(
    openRuntimeStorage(await load(duplicateCatalog), { dataRoot }),
    /Duplicate storage format: standard-sqlite-2/,
  );
  await writeCatalog(directory, [
    await catalogEntry(sqliteId),
    { manifest: manifest(disabledId), module: disabled, export: 'format' },
  ]);

  const disabledPrimary = createPluginRegistry({
    [sqliteId]: { enabled: false },
    [disabledId]: { enabled: false },
  });
  await assert.rejects(
    openRuntimeStorage(await load(catalog), { dataRoot }, disabledPrimary),
    /standard-sqlite-2-001: format_unavailable/,
  );
  assert.equal(
    disabledPrimary.list().find(({ manifest }) => manifest.id === sqliteId).installation.state,
    'unloaded',
  );
});
