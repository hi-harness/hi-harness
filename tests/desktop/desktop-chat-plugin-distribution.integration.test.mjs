import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { distributionRoot } from '../../scripts/dev/distribution.mjs';

test('the built catalog matches the selected plugin packages', async () => {
  const configured = JSON.parse(
    await readFile(join(distributionRoot, 'plugin-packages.json'), 'utf8'),
  );
  const catalog = JSON.parse(
    await readFile(join(distributionRoot, 'dist/plugin-catalog.json'), 'utf8'),
  );
  assert.ok(catalog.plugins.length > 0);
  const modules = new Set(configured.packages.map((p) => p.module));
  for (const entry of catalog.plugins) {
    if (entry.module) {
      const name = entry.module.match(/^\.\.\/node_modules\/(@[^/]+\/[^/]+)\//)?.[1];
      assert.ok(modules.has(name), entry.module);
    } else {
      assert.equal(entry.manifest.kind, 'pet');
      assert.ok(entry.files.length);
    }
  }
});

test('the installed SQLite v2 plugin provisions and reopens independent databases', async (t) => {
  const { loadInstalledPlugins } = await import('../../packages/plugin-sdk/dist/index.js');
  const installed = await loadInstalledPlugins(
    join(distributionRoot, 'dist/plugin-catalog.json'),
    () => assert.fail('The assembled catalog uses package-relative module paths'),
  );
  const formats = await installed.storages();
  const factories = formats.filter(
    (format) =>
      format.type === 'standard' && format.format === 'sqlite' && format.formatVersion === 2,
  );
  assert.equal(factories.length, 1);
  const [factory] = factories;
  const dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'hh-storage-plugin-')));
  const backends = new Set();
  t.after(async () => {
    await Promise.all([...backends].map((backend) => backend.close()));
    await rm(dataRoot, { recursive: true, force: true });
  });

  const config = factory.managedConfigSchema.parse({});
  const instances = [
    { instanceId: 'standard-sqlite-v2-001', value: 'first' },
    { instanceId: 'standard-sqlite-v2-002', value: 'second' },
  ];
  const context = {
    scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
    principalId: 'owner',
    requestId: 'storage-plugin',
    traceId: 'storage-plugin',
  };
  const opened = [];
  for (const { instanceId, value } of instances) {
    const options = { dataRoot, instanceId, exclusive: true };
    const backend = await factory.provisionManaged(config, {
      ...options,
      managedOperationId: 'provision-' + value,
    });
    backends.add(backend);
    assert.equal(
      dirname(dirname(backend.storage.databasePath)),
      join(dataRoot, 'db', 'instances', instanceId),
    );
    assert.equal(backend.storage.runSqlite, undefined);
    assert.equal(backend.storage.runSqliteControl, undefined);
    assert.equal(typeof backend.synchronousWrites.prepare, 'function');
    const expectedIdentity = await backend.migration.identify();
    opened.push({ options, expectedIdentity, backend, value });
    assert.equal(
      await backend.storage.transaction(context, (tx) => tx.get('plugin-test', 'same-id', 'core')),
      null,
    );
    await backend.storage.transaction(context, (tx) =>
      tx.put('plugin-test', { id: 'same-id', expectedRevision: null, value }, 'core'),
    );
  }

  for (const { options, expectedIdentity, backend, value } of opened) {
    await backend.close();
    backends.delete(backend);
    const reopened = await factory.create(config, { ...options, expectedIdentity, mode: 'reopen' });
    backends.add(reopened);
    assert.equal(reopened.storage.databasePath, expectedIdentity.location);
    const record = await reopened.storage.transaction(context, (tx) =>
      tx.get('plugin-test', 'same-id', 'core'),
    );
    assert.equal(record.value, value);
  }
});

test('skill sync and source operations require a registered distribution source', async () => {
  const { routeRuntime } = await import('../../packages/gateway/dist/runtime-routes.js');
  const calls = [];
  const source = {
    id: 'example',
    sync: async (ctx) => {
      calls.push(ctx);
      return { updated: [] };
    },
  };
  const context = { scope: { tenantId: 't', accountId: 'a', agentId: 'agent' } };
  const response = { writeHead() {}, end() {} };
  const route = (syncedSource, url, method, body = {}) =>
    routeRuntime(
      { skills: { syncedSource } },
      context,
      new URL(url, 'http://localhost'),
      { method },
      response,
      async () => body,
    );
  assert.equal(await route(undefined, '/v1/skills/example-sync', 'POST'), false);
  assert.equal(await route(source, '/v1/skills/other-sync', 'POST'), false);
  assert.deepEqual(calls, []);
  assert.equal(await route(source, '/v1/skills/example-sync', 'POST'), true);
  assert.deepEqual(calls, [context]);
  await assert.rejects(route(undefined, '/v1/skills/test?source=example', 'GET'), /invalid_input/);
  await assert.rejects(
    route(undefined, '/v1/skills/test/delete', 'POST', { source: 'example' }),
    /invalid_input/,
  );
  await assert.rejects(
    route(source, '/v1/skills/test/delete', 'POST', { source: 'builtin' }),
    /invalid_input/,
  );
});
