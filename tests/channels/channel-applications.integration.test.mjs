import assert from 'node:assert/strict';
import { loadInstalledPlugins } from '../../packages/plugin-sdk/dist/index.js';
import { manifest, apps } from '../fixtures/channel-applications.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSourceToolService } from '../../packages/tools/dist/index.js';
import { createChannelHost } from '../../packages/channel-host/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';

test('an unknown plugin discovers apps and independently manages connections through the product gateway', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-apps-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const context = {
    principalId: 'user',
    scope: { tenantId: 't', accountId: 'a', agentId: 'pa' },
    requestId: 'test',
    traceId: 'test',
  };
  const events = [];
  const catalog = join(root, 'plugins.json');
  await writeFile(
    catalog,
    JSON.stringify({
      version: 1,
      plugins: [
        { manifest, module: 'fixture', export: 'channelPlugin', configurationOptional: true },
      ],
    }),
  );
  const installed = await loadInstalledPlugins(
    catalog,
    () => new URL('../fixtures/channel-applications.mjs', import.meta.url).href,
  );
  const [factory] = installed.channels();
  assert.equal(factory.configurationOptional, true);
  const deployment = await factory.configure(
    {},
    { baseDirectory: root, dataDirectory: root, request: context },
  );
  const create = () =>
    createChannelHost({
      storage,
      channels: [],
      deployments: [
        deployment,
        {
          ...deployment,
          manifest: { ...manifest, id: 'broken' },
          applications: async () => {
            throw Error('offline');
          },
        },
      ],
      ingest: async (_context, event) => {
        events.push(event);
        return { status: 'persisted', eventId: 'one' };
      },
    });
  let host = create();
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    { authenticate: async () => context, channels: host, events: {} },
  );
  t.after(async () => {
    await gateway.close();
    await host.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  async function request(path, body) {
    const reply = await fetch(gateway.url + '/v1/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await reply.json();
    assert.ok(reply.ok, JSON.stringify(data));
    return data;
  }
  const initial = await request('channel-applications');
  assert.equal(initial.applications.length, 1);
  assert.deepEqual(initial.unavailable, ['broken']);
  apps.add('docs');
  assert.equal(
    (await request('channel-applications?search=doc')).applications[0].applicationId,
    'docs',
  );
  assert.deepEqual(await request('connections'), []);
  async function connect(applicationId) {
    const { connectionId } = await request('connections', { pluginId: manifest.id, applicationId });
    assert.deepEqual(await request('connections/' + connectionId + '/start', {}), {
      status: 'connected',
    });
    return connectionId;
  }
  const calendar = await connect('calendar'),
    other = await connect('calendar'),
    docs = await connect('docs');
  const settings = 'connections/' + calendar + '/settings';
  const route = 'connections/' + calendar + '/capabilities';
  const first = await request(route, { kind: 'tools', limit: 1 });
  assert.deepEqual(
    first.items.map((t) => t.id),
    ['calendar_read'],
  );
  assert.ok(first.nextCursor);
  const next = await request(route, { kind: 'tools', limit: 1, cursor: first.nextCursor });
  assert.deepEqual(
    next.items.map((t) => t.id),
    ['calendar_search'],
  );
  assert.equal(next.nextCursor, undefined);
  assert.equal(
    (await request('connections/' + calendar + '/capabilities', { kind: 'events', id: 'changed' }))
      .items[0].parameters.properties.folder.type,
    'string',
  );
  const service = createSourceToolService({}, host);
  assert.deepEqual(
    (await service.list(context)).map((t) => t.name),
    ['events_search', 'connections_discover', 'connections_execute', 'connections_subscribe'],
  );
  const run = async (name, input, who = context) =>
    service.invoke(who, { name, input, callId: 'test' });
  const discover = (connectionId, kind, id) =>
    run('connections_discover', { connectionId, kind, ...(id ? { id } : {}) });
  assert.equal((await discover(calendar, 'tools')).output[0].parameters, undefined);
  assert.equal(
    (await discover(calendar, 'tools', 'calendar_read')).output[0].parameters.type,
    'object',
  );
  assert.deepEqual((await discover(docs, 'events')).output, []);
  assert.equal(
    (
      await run('connections_execute', {
        connectionId: other,
        id: 'calendar_read',
        arguments: { connectionId: calendar },
      })
    ).output,
    other,
  );
  assert.equal(
    (
      await run('connections_subscribe', {
        connectionId: calendar,
        action: 'subscribe',
        id: 'changed',
        config: { folder: 'work' },
      })
    ).isError,
    false,
  );
  assert.equal(events[0].client.detail.connection_id, calendar);
  assert.equal((await request(settings)).subscriptions[0].scope, 'work');
  assert.equal((await discover(other, 'subscriptions')).output.listener, 'idle');
  await request(settings, { action: 'unsubscribe', id: 'one' });
  assert.deepEqual((await request(settings)).subscriptions, []);
  const stranger = { ...context, principalId: 'stranger' };
  assert.equal(
    (
      await run(
        'connections_execute',
        { connectionId: calendar, id: 'calendar_read', arguments: {} },
        stranger,
      )
    ).isError,
    true,
  );
  await host.close();
  host = create();
  await host.restore(context);
  const calendarView = (await host.catalog(context)).find((c) => c.connectionId === calendar);
  assert.equal(calendarView.supportsAdditionalAccounts, true);
  assert.equal(calendarView.presentation.name, 'Test calendar');
  assert.equal(await host.execute(context, docs, 'docs_read', {}), docs);
});

test('Direct keeps the registered schema and scopes execution to the selected active account', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-direct-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const context = { principalId: 'one', scope: { tenantId: 't', accountId: 'a', agentId: 'pa' } };
  const tool = {
    name: 'read_item',
    description: 'Read an item.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
  };
  const plugin = {
    manifest,
    tools: [tool],
    toolExposure: 'direct',
    async create() {
      return {
        capabilities: () => ({ ingress: [], outbound: false, resumable: false }),
        async start() {},
        async stop() {},
        async invokeTool(name, args) {
          return { name, args };
        },
        async configure() {},
      };
    },
  };
  const { assembleIngestion } = await import(
    '../../apps/runtime-service/dist/bootstrap/events/ingestion.js'
  );
  const ingestion = assembleIngestion(
    storage,
    {
      channels: [
        ...['second', 'first'].map((connectionId) => ({
          connectionId,
          principalId: 'one',
          plugin,
        })),
        { connectionId: 'separate', principalId: 'two', plugin },
      ],
    },
    {},
  );
  const host = ingestion.channels;
  t.after(async () => {
    await ingestion.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const service = createSourceToolService({}, host);
  const definition = (ids) => ({
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        connectionId: {
          type: 'string',
          enum: ids,
          description: 'Connected channel account to use.',
        },
      },
      required: ['key', 'connectionId'],
    },
  });
  const run = (name, input, who = context) => service.invoke(who, { name, input, callId: 'test' });
  const mounted = await service.list(context, undefined, 'registered');
  assert.deepEqual(mounted.at(-1), definition(['first', 'second']));
  assert.deepEqual(
    mounted.map((item) => item.name),
    [
      'events_search',
      'connections_discover',
      'connections_execute',
      'connections_subscribe',
      tool.name,
    ],
  );
  await ingestion.resume(context);
  await host.connect(context, 'first');
  assert.deepEqual((await service.list(context)).at(-1), definition(['first']));
  assert.deepEqual((await run(tool.name, { key: 'item', connectionId: 'first' })).output, {
    name: tool.name,
    args: { key: 'item' },
  });
  assert.deepEqual(
    (await run('connections_discover', { connectionId: 'first', kind: 'tools', id: tool.name }))
      .output,
    [],
  );
  assert.equal(
    (
      await run('connections_execute', {
        connectionId: 'first',
        id: tool.name,
        arguments: { key: 'item' },
      })
    ).isError,
    true,
  );
  assert.deepEqual(
    (await host.discover(context, 'first', { kind: 'tools', id: tool.name })).items[0].parameters,
    tool.inputSchema,
  );
  assert.equal(
    (
      await run('connections_subscribe', {
        connectionId: 'first',
        action: 'unsubscribe',
        id: 'sub',
      })
    ).isError,
    false,
  );
  assert.equal((await run(tool.name, { connectionId: 'separate', key: 'item' })).isError, true);
  await host.disconnect(context, 'first');
  assert.equal((await run(tool.name, { connectionId: 'first', key: 'item' })).isError, true);
});

test('the full runtime routes installed application catalogs without an ingestion configuration file', async (t) => {
  const { readConfig, startRuntimeService } = await import(
    '../../apps/runtime-service/dist/index.js'
  );
  const { readFile } = await import('node:fs/promises');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { randomUUID } = await import('node:crypto');
  const root = await mkdtemp(join(tmpdir(), 'hh-discovered-apps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installedPath = process.env.HH_PLUGIN_CATALOG;
  const local = JSON.parse(await readFile(installedPath, 'utf8')).plugins.find(
    (entry) => entry.manifest.id === 'local',
  );
  const catalog = join(root, 'catalog.json');
  const fixture = fileURLToPath(new URL('../fixtures/channel-applications.mjs', import.meta.url));
  await writeFile(
    catalog,
    JSON.stringify({
      version: 1,
      plugins: [
        { ...local, module: resolve(dirname(installedPath), local.module) },
        { manifest, module: fixture, export: 'channelPlugin', configurationOptional: true },
      ],
    }),
  );
  const token = randomUUID();
  const service = await startRuntimeService(
    readConfig(
      {},
      {
        version: 1,
        logLevel: 'silent',
        accounts: [{ tenantId: 'test', accountId: 'test', token }],
        storage: { dataRoot: root },
        gateway: { port: 0 },
        agent: { config: { workspaceRoot: join(root, 'pa') } },
        pluginCatalog: catalog,
      },
    ),
  );
  try {
    const response = await fetch(service.url + '/v1/channel-applications?search=calendar', {
      headers: { authorization: 'Bearer ' + token },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(
      (await response.json()).applications.map((app) => app.applicationId),
      ['calendar'],
    );
  } finally {
    await service.stop();
  }
});
