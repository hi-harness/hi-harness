import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPluginHost } from '../../packages/plugin-sdk/dist/index.js';
import { createDiagnosticQueries } from '../../packages/storage/dist/extension-storage.js';
import { createAgentDirectoryStore } from '../../packages/storage/dist/identity-storage.js';
import { openSqliteV2Layout } from '../../plugins/storage/sqlite/dist/v2/layout.js';
import { createSqliteV2Execution } from '../../plugins/storage/sqlite/dist/v2/record-routing.js';
import { createSqliteV2Storage } from '../../plugins/storage/sqlite/dist/v2/storage.js';
import { testDirectory } from '../support/test-directory.mjs';

const scope = { tenantId: 'local', accountId: 'one', agentId: 'default' };
const context = { scope, principalId: 'one' };
const put = (storage, name, id, value, domain) =>
  storage.transaction(context, (tx) => tx.put(name, { id, expectedRevision: null, value }, domain));
const get = (storage, name, id, domain) =>
  storage.transaction(context, (tx) => tx.get(name, id, domain));

async function setup(t, execution) {
  const root = join(await testDirectory('sqlite-v2-routing-'), 'candidate');
  const layout = await openSqliteV2Layout(root, 'create');
  const { storage } = createSqliteV2Storage(layout, { execution, readHistory: async () => null });
  t.after(() => storage.close());
  return { layout, storage };
}

test('routes PA records and prepares files before publishing the shared PA directory', async (t) => {
  const { layout, storage } = await setup(t);
  const account = { scope: { ...scope, agentId: '' }, principalId: 'one' };
  await storage.accountTransaction(account, async (tx) => {
    await assert.rejects(
      tx.getForUpdate('agent_directory_v1', 'directory', 'shared'),
      /storage_v2_agent_directory_locked_read_unsupported/,
    );
    await assert.rejects(
      tx.getForUpdate('agent_directory_v1', 'directory'),
      /storage_v2_invalid_record_domain/,
    );
    const previous = await tx.get('agent_directory_v1', 'directory', 'shared');
    assert.equal(previous, null);
    await tx.put(
      'agent_directory_v1',
      {
        id: 'directory',
        expectedRevision: null,
        value: { agents: [{ accountId: 'one', agentId: 'default' }] },
      },
      'shared',
    );
  });
  const agent = layout.getAgent(scope);
  assert.ok(agent);
  assert.equal(
    layout.shared.database.prepare('SELECT count(*) AS n FROM account_records').get().n,
    1,
  );

  const acquisition = JSON.stringify(['one', 'mail-source', 'mail']);
  const receipt = JSON.stringify(['one', 'mail-source', 'send_route_' + 'a'.repeat(64)]);
  await storage.transaction(context, async (tx) => {
    await tx.put(
      'events',
      { id: 'raw', expectedRevision: null, value: { eventId: 'raw' } },
      'events',
    );
    await tx.put(
      'channel_checkpoints',
      {
        id: acquisition,
        expectedRevision: null,
        value: 'offset',
      },
      'events',
    );
  });
  await put(storage, 'channel_checkpoints', receipt, 'sent', 'core');
  assert.equal(
    agent.files.events.database.prepare('SELECT count(*) AS n FROM event_records').get().n,
    2,
  );
  assert.equal(
    agent.files.core.database.prepare('SELECT count(*) AS n FROM pa_core_records').get().n,
    1,
  );
  const checkpoints = await storage.transaction(context, async (tx) => {
    const input = [receipt, acquisition];
    return [
      ...(await tx.getMany('channel_checkpoints', input, 'core')),
      ...(await tx.getMany('channel_checkpoints', input, 'events')),
    ];
  });
  assert.deepEqual(
    checkpoints.map((row) => row.value),
    ['sent', 'offset'],
  );
  const other = { scope: { ...scope, accountId: 'other' }, principalId: 'other' };
  assert.equal(await storage.transaction(other, (tx) => tx.get('events', 'raw', 'events')), null);

  await put(
    storage,
    'codex-sidechat-model-forks',
    'fork',
    { profile: 'new-model' },
    'conversations',
  );
  assert.equal(
    agent.files.conversations.database
      .prepare(
        "SELECT count(*) AS n FROM conversation_records WHERE collection='codex-sidechat-model-forks'",
      )
      .get().n,
    1,
  );
  await assert.rejects(put(storage, 'unknown-collection', 'bad', null), /invalid_record_domain/);
  await assert.rejects(
    storage.transaction(context, async (tx) => {
      await tx.put('events', { id: 'rollback', expectedRevision: null, value: {} }, 'events');
      await tx.put(
        'conversation-views',
        { id: 'unsafe', expectedRevision: null, value: {} },
        'conversations',
      );
    }),
    /cross_file_write_requires_handoff/,
  );
  assert.equal(await get(storage, 'events', 'rollback', 'events'), null);
  assert.equal(await get(storage, 'conversation-views', 'unsafe', 'conversations'), null);
});

test('routes opaque labels by explicit domain through plugin storage hooks', async (t) => {
  const { storage } = await setup(t);
  const host = createPluginHost({ storage, pushMessage: async () => {} });
  t.after(() => host.close());
  const collection = 'example-plugin/preferences.v3';
  const seen = [];
  host.register({
    definition: {
      manifest: {
        id: 'custom-record-observer',
        kind: 'extension',
        version: '1.0.0',
        contractVersion: 1,
        implementation: 'implemented',
        capabilities: ['storage:intercept'],
      },
      async create(plugin) {
        plugin.storage.intercept({
          collections: [collection],
          async afterRead({ domain, record }) {
            return record ? { ...record.value, observedDomain: domain } : null;
          },
          async beforeWrite({ domain, value }) {
            seen.push(['write', domain]);
            return value;
          },
          async beforeDelete({ domain, record }) {
            seen.push(['delete', domain, record.value.enabled]);
          },
        });
      },
    },
    grants: ['storage:intercept'],
    storageCollections: [collection],
  });
  await host.enable(context, 'custom-record-observer');
  const run = (operation) => host.wrapStorage(storage).transaction(context, operation);
  const input = (id, enabled, expectedRevision = null) => ({
    id,
    expectedRevision,
    value: { enabled },
  });
  const [first, second] = await run(async (tx) => [
    await tx.put(collection, input('a', true), 'core'),
    await tx.put(collection, input('b', false), 'core'),
  ]);
  await run((tx) => tx.put(collection, input('a', false), 'conversations'));
  const coreValue = { enabled: true, observedDomain: 'core' };
  await run(async (tx) => {
    assert.deepEqual((await tx.get(collection, 'a', 'core')).value, coreValue);
    assert.equal((await tx.get(collection, 'a', 'conversations')).value.enabled, false);
    assert.equal(await tx.get(collection, 'a', 'events'), null);
    assert.deepEqual(
      (await tx.getMany(collection, ['b', 'missing', 'a'], 'core')).map(({ id }) => id),
      ['b', 'a'],
    );
    assert.equal(
      (await tx.getItem(collection, 'a', (value) => value.observedDomain, 'projection', 'core'))
        .value,
      'core',
    );
    const page = await tx.list(collection, { limit: 1 }, 'core');
    assert.deepEqual(
      page.items.map(({ id, value }) => [id, value]),
      [['a', coreValue]],
    );
    assert.deepEqual(
      (await tx.list(collection, { limit: 1, cursor: page.nextCursor }, 'core')).items.map(
        ({ id }) => id,
      ),
      ['b'],
    );
    assert.equal(await tx.canReuse(collection, 'a', first.revision, 'core'), false);
  });
  await storage.transaction(context, async (tx) => {
    assert.equal(await tx.canReuse(collection, 'b', second.revision, 'core'), true);
    assert.equal(await tx.canReuse(collection, 'b', second.revision, 'conversations'), false);
    const selectFlag = ({ enabled }) => enabled;
    assert.equal((await tx.getItem(collection, 'a', selectFlag, 'flag', 'core')).value, true);
    assert.equal(
      (await tx.getItem(collection, 'a', selectFlag, 'flag', 'conversations')).value,
      false,
    );
  });
  await assert.rejects(
    run(async (tx) => {
      await tx.put(collection, input('b', true, second.revision), 'core');
      await tx.getForUpdate(collection, 'a', 'conversations');
    }),
    /cross_file_write_requires_handoff/,
  );
  assert.equal((await run((tx) => tx.get(collection, 'b', 'core'))).value.enabled, false);

  await run(async (tx) => {
    const record = await tx.getForUpdate(collection, 'a', 'core');
    assert.deepEqual(record.value, coreValue);
    await tx.put(collection, input('a', false, record.revision), 'core');
    await tx.delete(collection, 'a', 'core');
  });
  assert.equal(await run((tx) => tx.get(collection, 'a', 'core')), null);
  assert.ok(await run((tx) => tx.get(collection, 'a', 'conversations')));
  const other = { scope: { ...scope, accountId: 'other' }, principalId: 'other' };
  assert.equal(
    await storage.transaction(other, (tx) => tx.get(collection, 'a', 'conversations')),
    null,
  );
  await assert.rejects(
    run((tx) => tx.get(collection, 'a', 'shared')),
    /invalid_collection_scope/,
  );
  await assert.rejects(
    run((tx) => tx.get(collection, 'a', 'unknown')),
    /invalid_record_domain/,
  );
  assert.ok(seen.some(([op, domain]) => op === 'write' && domain === 'conversations'));
  assert.deepEqual(seen.at(-1), ['delete', 'core', false]);
});

test('routes scoped statistics, aggregates the account, and fences an occupied guest destination', async (t) => {
  const { storage } = await setup(t);
  const now = new Date().toISOString();
  const destination = { ...scope, accountId: 'member-two' };
  const account = {
    tenantId: destination.tenantId,
    accountId: destination.accountId,
    username: 'fixture',
    passwordHash: 'hash',
    createdAt: now,
  };
  await storage.accounts.create(account);
  const makeUsage = (suffix, inputTokens) => ({
    id: suffix,
    scenario: 'main_chat',
    sessionId: 'conversation',
    sequence: 1,
    title: 'Fixture',
    occurredAt: now,
    source: 'background',
    usage: { inputTokens, outputTokens: 2 },
  });
  await storage.intelligence.usage.upsert(context, makeUsage('main', 1));
  await storage.intelligence.usage.upsert(
    { ...context, scope: { ...scope, agentId: 'other' } },
    makeUsage('other', 3),
  );
  await storage.intelligence.usage.upsert(
    { scope: destination, principalId: 'member-two' },
    makeUsage('outside', 100),
  );
  const window = ['2000-01-01T00:00:00Z', '2100-01-01T00:00:00Z'];
  const totals = await storage.intelligence.usage.accountTotals(context, ...window);
  assert.equal(totals.background.totalTokens, 8);
  const [operation] = await storage.intelligence.usage.aggregate(context, ...window, 0, {
    allAgents: true,
  });
  assert.equal(operation.totals.totalTokens, 8);
  await assert.rejects(
    storage.accounts.claimGuest(account, { tenantId: 'local', accountId: 'local-user' }, false),
    { code: 'local_data_conflict' },
  );
});

test('pins both diagnostic files and permits new writes after the snapshot', async (t) => {
  const { storage } = await setup(t);
  await put(storage, 'events', 'initial', {}, 'events');
  await put(storage, 'conversation-views', 'initial', {}, 'conversations');
  await storage.diagnosticTransaction(context, async (snapshot) => {
    await put(storage, 'events', 'later', {}, 'events');
    await put(storage, 'conversation-views', 'later', {}, 'conversations');
    assert.equal((await snapshot.list('events', { limit: 10 }, 'events')).items.length, 1);
    assert.equal(
      (await snapshot.list('conversation-views', { limit: 10 }, 'conversations')).items.length,
      1,
    );
    await assert.rejects(
      snapshot.put('events', { id: 'bad', expectedRevision: null, value: {} }, 'events'),
      /diagnostics_read_only/,
    );
  });
  assert.ok(await get(storage, 'events', 'later', 'events'));
  assert.ok(await get(storage, 'conversation-views', 'later', 'conversations'));
});

test('serializes concurrent creates for the same account without orphaned PA files', async (t) => {
  const { layout, storage } = await setup(t);
  const accounts = createAgentDirectoryStore(storage);
  const account = { scope: { ...scope, agentId: '' }, principalId: 'one' };
  const repeated = { clientAgentId: 'same-request', name: 'New PA' };
  const [first, replay, second] = await Promise.all([
    accounts.create(account, repeated),
    accounts.create(account, repeated),
    accounts.create(account, { clientAgentId: 'independent-request', name: 'Another PA' }),
  ]);
  assert.equal(first.agentId, replay.agentId);
  assert.notEqual(first.agentId, second.agentId);
  const visible = (await accounts.list(account)).map(({ agentId }) => agentId).sort();
  assert.deepEqual(visible, ['default', first.agentId, second.agentId].sort());
  assert.deepEqual(
    layout
      .listAgents()
      .map(({ scope }) => scope.agentId)
      .sort(),
    visible,
  );
});

test('keeps intercepted diagnostic scans on their original paired snapshot', async (t) => {
  const { storage } = await setup(t);
  const host = createPluginHost({ storage, pushMessage: async () => {} });
  t.after(() => host.close());
  host.register({
    definition: {
      manifest: {
        id: 'filtered-diagnostics',
        kind: 'extension',
        version: '1.0.0',
        contractVersion: 1,
        implementation: 'implemented',
        capabilities: ['storage:intercept'],
      },
      async create(plugin) {
        plugin.storage.intercept({
          collections: ['events'],
          async afterRead({ record }) {
            return record?.id === 'hidden' ? null : (record?.value ?? null);
          },
        });
      },
    },
    grants: ['storage:intercept'],
    storageCollections: ['events'],
  });
  await host.enable(context, 'filtered-diagnostics');
  const at = '2026-11-05T03:14:39.000Z';
  const event = { received: { event: { timestamp: at } } };
  for (const id of ['visible', 'hidden']) await put(storage, 'events', id, event, 'events');
  await put(storage, 'conversation-views', 'main', { conversationId: 'main' }, 'conversations');
  function detail(runId) {
    return { run: { runId, conversationId: 'main', startedAt: at }, events: [] };
  }
  await put(
    storage,
    'conversation-run-details',
    'earlier-run',
    detail('earlier-run'),
    'conversations',
  );
  const diagnostics = createDiagnosticQueries(host.wrapStorage(storage));
  const rows = [];
  await diagnostics.scan(
    context,
    { from: '2026-11-05T03:14:00.000Z', to: '2026-11-05T03:16:00.000Z' },
    async (row) => {
      rows.push(row);
      if (row.id === 'visible') {
        await put(storage, 'events', 'later-event', event, 'events');
        await put(
          storage,
          'conversation-run-details',
          'later-run',
          detail('later-run'),
          'conversations',
        );
      }
    },
  );
  assert.deepEqual(
    rows.filter(({ collection }) => collection === 'events').map(({ id }) => id),
    ['visible'],
  );
  assert.deepEqual(
    rows.filter(({ collection }) => collection === 'conversation-run-details').map(({ id }) => id),
    ['earlier-run'],
  );
  assert.ok(await get(storage, 'conversation-run-details', 'later-run', 'conversations'));
});

test('does not acquire write transactions on stats files with no prompt retention victims', async (t) => {
  const execution = createSqliteV2Execution();
  const writePaths = [];
  const { layout, storage } = await setup(t, {
    run: execution.run,
    write(file, action) {
      writePaths.push(file.path);
      return execution.write(file, action);
    },
  });
  const other = { ...scope, agentId: 'other' };
  await layout.ensureAgent(other);
  await storage.intelligence.prompts.settings(context, true);
  writePaths.length = 0;
  await storage.intelligence.prompts.record(context, 'observation', 'provider_request', () => ({
    system: 'fixture',
  }));
  assert.equal(writePaths.includes(layout.getAgent(other).files.stats.path), false);
  assert.equal(
    layout
      .getAgent(scope)
      .files.stats.database.prepare('SELECT count(*) AS n FROM prompt_captures')
      .get().n,
    1,
  );
});

test('reuses a provisioned PA on reopen after an interrupted directory commit', async (t) => {
  const execution = createSqliteV2Execution();
  let failPublication = false;
  const { layout, storage } = await setup(t, {
    run: execution.run,
    write(file, action) {
      if (failPublication && file.domain === 'shared') {
        failPublication = false;
        return Promise.reject(new Error('interrupted before PA directory commit'));
      }
      return execution.write(file, action);
    },
  });
  const account = { scope: { ...scope, agentId: '' }, principalId: 'one' };
  const request = { clientAgentId: 'interrupted-create', name: 'Recoverable PA' };
  failPublication = true;
  await assert.rejects(
    createAgentDirectoryStore(storage).create(account, request),
    /interrupted before PA directory commit/,
  );
  assert.equal(
    layout.shared.database
      .prepare("SELECT count(*) AS n FROM account_records WHERE collection='agent_directory_v1'")
      .get().n,
    0,
  );
  const provisioned = layout.listAgents().find(({ scope }) => scope.agentId !== 'default');
  assert.ok(provisioned);
  const fileIdentities = Object.values(provisioned.files).map(({ identity }) => identity);
  assert.equal(fileIdentities.length, 5);

  await storage.close();
  const reopened = await openSqliteV2Layout(layout.root, 'reopen');
  const { storage: restarted } = createSqliteV2Storage(reopened, { readHistory: async () => null });
  t.after(() => restarted.close());
  const directory = createAgentDirectoryStore(restarted);
  const agent = await directory.create(account, request);
  assert.equal(agent.agentId, provisioned.scope.agentId);
  assert.deepEqual(
    Object.values(reopened.getAgent(provisioned.scope).files).map(({ identity }) => identity),
    fileIdentities,
  );
  assert.deepEqual(
    (await directory.list(account)).map(({ agentId }) => agentId).sort(),
    reopened
      .listAgents()
      .map(({ scope }) => scope.agentId)
      .sort(),
  );
  assert.equal(reopened.listAgents().length, 2);
});
