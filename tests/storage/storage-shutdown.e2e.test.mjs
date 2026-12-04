import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  readConfig,
  startIngestionService,
  startRuntimeService,
} from '../../apps/runtime-service/dist/index.js';
import { installedPlugins } from '../../apps/runtime-service/dist/installed-plugins.js';
import { createDebugExecution, debugContext } from '../../packages/conversations/dist/debug.js';
import { testDirectory } from '../support/test-directory.mjs';

async function withTransientCloseFailure(attemptedClose) {
  const installed = await installedPlugins();
  const wrap = (backend) => ({
    ...backend,
    async close() {
      if (attemptedClose() === 1) throw new Error('Transient storage close failure');
      await backend.close();
    },
  });
  return {
    ...installed,
    async storages(isEnabled) {
      return (await installed.storages(isEnabled)).map((registration) =>
        registration.type === 'standard' &&
        registration.format === 'sqlite' &&
        registration.formatVersion === 2
          ? {
              ...registration,
              async provisionManaged(config, context) {
                return wrap(await registration.provisionManaged(config, context));
              },
              async create(config, context) {
                return wrap(await registration.create(config, context));
              },
            }
          : registration,
      );
    },
  };
}

async function runtimeStart(dataDirectory, plugins) {
  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      startup: { deferEventQueueIndexes: true },
      gateway: { port: 0 },
      storage: { dataRoot: dataDirectory },
      agent: { config: { workspaceRoot: join(dataDirectory, 'agents') } },
    },
  );
  return () =>
    startRuntimeService(config, {
      installedPlugins: plugins,
      context: debugContext,
      createExecution: ({ storage }) => createDebugExecution(storage, 0),
    });
}

async function ingestionStart(dataDirectory, plugins) {
  const runtimeConfigPath = join(dataDirectory, 'profiles.json');
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({ profiles: [{ profileId: 'codex', kind: 'codex', cwd: dataDirectory }] }),
  );
  return () =>
    startIngestionService({
      dataDirectory,
      installedPlugins: plugins,
      runtimeConfigPath,
      gateway: { host: '127.0.0.1', port: 0 },
      token: 'storage-shutdown-integration-fixture-token',
      channels: [],
      context: {
        scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
        principalId: 'owner',
        requestId: 'storage-shutdown',
        traceId: 'storage-shutdown',
      },
    });
}

for (const [name, prepareStart] of [
  ['Runtime', runtimeStart],
  ['Independent ingestion', ingestionStart],
]) {
  test(`${name} retries a transient storage close and can reopen in the same process`, async (t) => {
    const dataDirectory = await testDirectory('storage-shutdown-');
    let closeAttempts = 0;
    const plugins = await withTransientCloseFailure(() => ++closeAttempts);
    const start = await prepareStart(dataDirectory, plugins);
    const owners = join(dataDirectory, 'db', '.runtime-owners');
    let service = await start();
    t.after(() => service.stop());
    assert.equal((await readdir(owners)).length, 1);
    await service.stop();
    assert.equal(closeAttempts, 2);
    assert.deepEqual(await readdir(owners), []);
    service = await start();
    assert.equal((await readdir(owners)).length, 1);
    await service.stop();
    assert.equal(closeAttempts, 3);
    assert.deepEqual(await readdir(owners), []);
  });
}
