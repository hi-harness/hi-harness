import { testDirectory } from '../support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPluginHost } from '../../packages/plugin-sdk/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';

const alice = {
  scope: { tenantId: 't', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'request',
  traceId: 'trace',
};
async function eventually(check) {
  for (let i = 0; i < 150; i++) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  throw new Error('Expected state was not reached');
}
async function directory(t) {
  const directory = await testDirectory('hh-plugins-');

  return path.join(directory, 'state.sqlite');
}
async function fixture(t, registrations) {
  const storage = await openSqliteStorage(await directory(t));
  const host = createPluginHost({
    storage,
    pushMessage: async () => {
      throw new Error('Not configured');
    },
  });
  for (const registration of registrations) host.register(registration);
  t.after(async () => {
    await host.close();
    await storage.close();
  });
  return { storage, host, hooked: host.wrapStorage(storage) };
}
function registration(id, capabilities, create, extra = {}) {
  return {
    definition: {
      manifest: {
        id,
        kind: 'extension',
        version: '1.0.0',
        contractVersion: 1,
        implementation: 'experimental',
        capabilities,
      },
      create,
    },
    grants: capabilities,
    ...extra,
  };
}

test('disabling drains existing callbacks, aborts the activation and revokes old host APIs after re-enable', async (t) => {
  let api;
  let finish;
  let started;
  let stops = 0;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const f = await fixture(t, [
    registration('lifecycle', ['http:register', 'storage:write'], async (context) => {
      api = context;
      context.http.register({
        method: 'GET',
        path: '/slow',
        async handle() {
          started();
          await new Promise((resolve) => {
            finish = resolve;
          });
          return { body: 'finished' };
        },
      });
      return {
        async stop() {
          stops++;
        },
      };
    }),
  ]);
  await f.host.enable(alice, 'lifecycle');
  const oldApi = api;
  const running = f.host.handleHttp(alice, 'lifecycle', 'GET', '/slow', { query: {}, body: null });
  await entered;
  let disabled = false;
  const disabling = f.host.disable(alice, 'lifecycle').then(() => {
    disabled = true;
  });
  await eventually(() => oldApi.signal.aborted);
  assert.equal(disabled, false);
  await assert.rejects(
    f.host.handleHttp(alice, 'lifecycle', 'GET', '/slow', { query: {}, body: null }),
    { code: 'not_found' },
  );
  finish();
  await running;
  await disabling;
  assert.equal(stops, 1);
  await f.host.enable(alice, 'lifecycle');
  assert.throws(
    () => oldApi.storage.put({ id: 'bad', expectedRevision: null, value: 'bad' }),
    /revoked/,
  );
  assert.equal(
    (await api.storage.put({ id: 'ok', expectedRevision: null, value: 'ok' })).revision,
    1,
  );
});
