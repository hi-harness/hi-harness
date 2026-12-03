import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('the installed SQLite storage plugin opens independent databases', async (t) => {
  const { loadInstalledPlugins } = await import('../../packages/plugin-sdk/dist/index.js');
  const installed = await loadInstalledPlugins(
    join(distributionRoot, 'dist/plugin-catalog.json'),
    () => assert.fail('The assembled catalog uses package-relative module paths'),
  );
  const formats = await installed.storages();
  const factories = formats.filter(
    (format) =>
      format.type === 'standard' && format.format === 'sqlite' && format.formatVersion === 1,
  );
  assert.equal(factories.length, 1);
  const [factory] = factories;
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-storage-plugin-'));
  const backends = [];
  t.after(async () => {
    await Promise.all(backends.map((backend) => backend.close()));
    await rm(dataRoot, { recursive: true, force: true });
  });
  const options = factory.configSchema.parse({});
  const first = await factory.create(options, { dataRoot, instanceId: 'standard-sqlite-1-001' });
  backends.push(first);
  const second = await factory.create(options, { dataRoot, instanceId: 'standard-sqlite-1-002' });
  backends.push(second);
  assert.equal(first.storage.databasePath, join(await realpath(dataRoot), 'db', 'pa.sqlite'));
  assert.notEqual(first.storage.databasePath, second.storage.databasePath);
  assert.equal(first.storage.runSqlite, undefined);
  assert.equal(first.storage.runSqliteControl, undefined);
  assert.equal(typeof first.replication.apply, 'function');
  const context = {
    scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
    principalId: 'owner',
    requestId: 'storage-plugin',
    traceId: 'storage-plugin',
  };
  await first.storage.transaction(context, (tx) =>
    tx.put('plugin-test', { id: 'first', expectedRevision: null, value: 'first' }),
  );
  assert.equal(
    await second.storage.transaction(context, (tx) => tx.get('plugin-test', 'first')),
    null,
  );
  assert.equal(
    (await first.storage.transaction(context, (tx) => tx.get('plugin-test', 'first'))).value,
    'first',
  );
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
