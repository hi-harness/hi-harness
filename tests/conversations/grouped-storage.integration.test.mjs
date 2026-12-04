import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createPluginHost } from '../../packages/plugin-sdk/dist/index.js';
import { createChatStore } from '../../packages/storage/dist/chat-storage.js';
import { createAgentDirectoryStore } from '../../packages/storage/dist/identity-storage.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

function accountContext(accountId) {
  return {
    scope: { tenantId: 'team', accountId },
    principalId: accountId,
    requestId: 'request',
    traceId: 'trace',
  };
}

async function database() {
  return openSqliteStorage(path.join(await testDirectory('hh-grouped-storage-'), 'state.sqlite'));
}

test('chat storage preserves PluginHost read and write interceptors', async (t) => {
  const storage = await database();
  const host = createPluginHost({ storage, pushMessage: async () => {} });
  t.after(async () => {
    await host.close();
    await storage.close();
  });
  const account = accountContext('alice');
  const context = { ...account, scope: { ...account.scope, agentId: 'default' } };
  const collection = 'conversation-creations';
  let intercepted = 0;
  host.register({
    definition: {
      manifest: {
        id: 'chat-storage-hooks',
        kind: 'extension',
        version: '1.0.0',
        contractVersion: 1,
        implementation: 'implemented',
        capabilities: ['storage:intercept'],
      },
      async create(plugin) {
        plugin.storage.intercept({
          collections: [collection],
          async beforeWrite({ value }) {
            intercepted++;
            return 'stored:' + value;
          },
          async afterRead({ record }) {
            return record ? 'visible:' + record.value : null;
          },
        });
        return {};
      },
    },
    grants: ['storage:intercept'],
    storageCollections: [collection],
  });
  await host.enable(context, 'chat-storage-hooks');

  const chats = createChatStore(host.wrapStorage(storage));
  await chats.write(context, (tx) =>
    tx.put(collection, { id: 'conversation', expectedRevision: null, value: 'conversation' }),
  );
  const saved = await storage.transaction(context, (tx) => tx.get(collection, 'conversation'));
  const visible = await chats.read(context, (tx) => tx.get(collection, 'conversation'));
  assert.equal(saved.value, 'stored:conversation');
  assert.equal(visible.value, 'visible:stored:conversation');
  assert.equal(intercepted, 1);
  await assert.rejects(
    chats.read(context, (tx) => tx.get('agent_directory_v1', 'directory')),
    { code: 'forbidden' },
  );
});

test('agent directory idempotency and account isolation survive a store reopen', async (t) => {
  const databasePath = path.join(await testDirectory('hh-agent-directory-'), 'state.sqlite');
  let storage = await openSqliteStorage(databasePath);
  t.after(() => storage.close());
  const alice = accountContext('alice');
  const bob = accountContext('bob');
  const agents = createAgentDirectoryStore(storage, async () => 'en');
  const input = { clientAgentId: 'client-key', name: 'Research' };
  const initial = await agents.create(alice, input);
  const bobAgent = await agents.create(bob, input);
  assert.notEqual(bobAgent.agentId, initial.agentId);
  assert.equal(await agents.get(bob, initial.agentId), null);
  await agents.rename(alice, initial.agentId, 'Team research');

  await storage.close();
  storage = await openSqliteStorage(databasePath);
  const reopened = createAgentDirectoryStore(storage, async () => 'zh-CN');
  const replay = await reopened.create(alice, input);
  assert.equal(replay.agentId, initial.agentId);
  assert.equal(replay.name, initial.name);
  assert.equal(replay.nameOverride, 'Team research');
  assert.equal(replay.initialDisplayLanguage, 'en');
  await assert.rejects(reopened.create(alice, { ...input, name: 'Different' }), {
    code: 'conflict',
  });
});

test('Run usage becomes pending in the same transaction as the Run and survives stale acknowledgements', async (t) => {
  const storage = await database();
  t.after(() => storage.close());
  const account = accountContext('alice');
  const context = { ...account, scope: { ...account.scope, agentId: 'default' } };
  const chats = createChatStore(storage);
  const runId = 'run';
  const ledger = {
    principalId: context.principalId,
    requestHash: 'request-hash',
    binding: { bindingId: 'binding', sessionEpoch: 1, acceptedThroughSeq: 0 },
    items: {},
  };
  const detail = { run: { runId, conversationId: 'conversation' }, events: [] };
  const snapshot = () =>
    chats.read(context, async (tx) => ({
      ledger: await tx.get('conversation-runs', runId),
      detail: await tx.runDetail(runId),
      pending: (await tx.pendingRunUsage({ limit: 10 })).items,
    }));

  await assert.rejects(
    chats.write(context, async (tx) => {
      await tx.saveNativeRun(runId, ledger, detail, null, 1);
      throw new Error('Roll back the Run');
    }),
    /Roll back the Run/,
  );
  assert.deepEqual(await snapshot(), { ledger: null, detail: null, pending: [] });

  await chats.write(context, (tx) => tx.saveNativeRun(runId, ledger, detail, null, 1));
  const first = await snapshot();
  assert.deepEqual(first.ledger.value, ledger);
  assert.deepEqual(first.detail.value, detail);
  assert.deepEqual(first.pending[0].value, { runId, principalId: 'alice', sequence: 1 });

  await chats.write(context, (tx) => tx.saveNativeRun(runId, ledger, detail, 1, 2));
  await assert.rejects(
    chats.write(context, (tx) => tx.saveNativeRun(runId, ledger, detail, 1, 3)),
    { code: 'conflict' },
  );
  assert.equal(
    await chats.write(context, (tx) => tx.acknowledgeRunUsage(runId, 1, first.pending[0].revision)),
    false,
  );
  const latest = await snapshot();
  assert.equal(latest.pending[0].value.sequence, 2);
  assert.equal(
    await chats.write(context, (tx) =>
      tx.acknowledgeRunUsage(runId, 2, latest.pending[0].revision),
    ),
    true,
  );
  assert.deepEqual((await snapshot()).pending, []);
});
