import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRuntimeHost } from '../../apps/runtime-service/dist/harnesses.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { createSessionReferenceService } from '../../packages/context/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

test('Codex references distinguish a missing CLI from a failed reader startup and retry on reopen', async () => {
  const root = await testDirectory('hh-reference-startup-');
  let entry;
  const host = createRuntimeHost({
    profiles: [
      {
        profileId: 'codex',
        hostId: 'local',
        kind: 'codex',
        driver: { kind: 'codex', options: { cwd: root }, historyHome: root },
      },
    ],
    harnessInstallations: { discover: async () => entry },
  });
  const context = {
    principalId: 'test',
    scope: { tenantId: 'local', accountId: 'test', agentId: 'default' },
  };
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      authenticate: async () => context,
      sessionReferences: createSessionReferenceService({
        root,
        providers: async (ctx) => host.referenceProviders(ctx),
      }),
    },
  );
  async function list() {
    const response = await fetch(gateway.url + '/v1/chat/references/list', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId: 'codex:codex' }),
    });
    return { status: response.status, body: await response.json() };
  }
  try {
    // The inference entry point shares CLI discovery with references.
    await assert.rejects(host.checkInference(context, 'codex'), (error) => {
      assert.equal(error.message, 'harness_cli_missing');
      assert.equal(error.code, undefined);
      return true;
    });
    const missing = { status: 503, body: { error: 'harness_cli_missing' } };
    assert.deepEqual(await list(), missing);
    entry = { command: process.execPath, args: ['-e', 'process.exit(1)', '--'] };
    assert.deepEqual(await list(), { status: 503, body: { error: 'harness_startup_failed' } });
    entry = undefined;
    assert.deepEqual(await list(), missing);
  } finally {
    await gateway.close();
    await host.close();
  }
});
