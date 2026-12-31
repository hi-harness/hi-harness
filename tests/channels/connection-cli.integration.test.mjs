import assert from 'node:assert/strict';
import test from 'node:test';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { hh } from '../support/hh-cli.mjs';
import { runtime, token } from '../support/npm-runtime.mjs';

test('hh manages a live Webhook, inspects events and resumes the same connection', async (t) => {
  const service = await runtime(t);
  const run = (...args) => hh(service.url, token, args);
  const add = ['connection', 'add', 'webhook', 'webhook'];
  await assert.rejects(run(...add), { stderr: /--name.*userCreated.*invalid_input/ });
  const { connectionId: id, state } = await run(...add, '--name', 'Release');
  assert.equal(state, 'connected');
  const catalog = await run('connection', 'list');
  const connection = catalog.items.find((item) => item.connectionId === id);
  assert.equal(connection.name, 'Release');
  assert.equal(connection.canCopyIngressUrl, true);
  await assert.rejects(run('connection', 'webhook-url', id), { stderr: /--reveal/, stdout: '' });
  const { url } = await run('connection', 'webhook-url', id, '--reveal');
  const key = new URL(url).searchParams.get('key');
  assert.ok(key);
  assert.equal(JSON.stringify(catalog).includes(key), false);

  const post = (body) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const payload = { event_id: 'release-1', text: 'Release report ready' };
  const [receipt] = await (await post(payload)).json();
  assert.equal(receipt.status, 'persisted');
  assert.equal((await (await post(payload)).json())[0].status, 'duplicate');
  const list = await run('event', 'list', '--limit', '1');
  assert.equal(list.items[0].connectionId, id);
  assert.equal(list.items[0].eventId, receipt.eventId);
  assert.equal(JSON.stringify(list).includes(payload.text), false);
  const event = await run('event', 'show', receipt.eventId);
  assert.deepEqual(event.received.event.body, payload);
  assert.equal(event.received.event.client.detail.connection_id, id);
  const status = await run('connection', 'status', id);
  assert.equal(status.sourceLatestEventAt.events, event.received.event.timestamp);

  await run('connection', 'disconnect', id);
  assert.equal((await run('connection', 'status', id)).state, 'disconnected');
  assert.equal((await post(payload)).status, 401);
  const restored = await run('connection', 'connect', id);
  assert.equal(restored.connectionId, id);
  assert.equal(restored.name, 'Release');
  assert.equal(restored.state, 'connected');
  const [next] = await (await post({ event_id: 'release-2' })).json();
  assert.equal(next.status, 'persisted');
  const page = await run('event', 'list', '--limit', '1');
  assert.equal(page.items[0].eventId, next.eventId);
  const older = await run('event', 'list', '--limit', '1', '--cursor', page.nextCursor);
  assert.equal(older.items[0].eventId, receipt.eventId);
});

test('hh supports channel choices and flow status without exposing URLs or revoking grants', async (t) => {
  const item = {
    connectionId: 'mail',
    pluginId: 'mail',
    presentation: { name: 'Mail' },
    state: 'disconnected',
  };
  const choices = [{ id: 'existing', label: 'Existing account' }];
  const flow = {
    flowId: 'flow',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    authorizationUrl: 'https://example.com/?code=private',
  };
  const actions = [];
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      authenticate: async () => ({
        principalId: 'user',
        scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
        requestId: 'test',
        traceId: 'test',
      }),
      channels: {
        applications: async (_, query) => {
          actions.push(['discover', query.search, query.cursor, query.logos]);
          return {
            applications: [
              { pluginId: 'mail', applicationId: 'inbox', presentation: item.presentation },
            ],
            categories: [],
            unavailable: [],
            nextCursor: 'third',
          };
        },
        catalog: async () => [item],
        beginConnection: async (_, id, choice) => {
          actions.push(['start', id, choice]);
          return choice
            ? { status: 'authorizing', flow }
            : { status: 'choose', label: 'Select account', choices };
        },
        authorizationStatus: async (_, flowId) => {
          actions.push(['status', flowId]);
          return 'continue';
        },
        disconnect: async (_, id) => actions.push(['disconnect', id]),
        revoke: async (_, id) => actions.push(['revoke', id]),
      },
      events: {},
    },
  );
  t.after(() => gateway.close());
  const run = (...args) => hh(gateway.url, token, ['connection', ...args]);
  const page = await run('discover', '--search', 'Mail', '--cursor', 'second');
  assert.deepEqual(page.items, [{ pluginId: 'mail', applicationId: 'inbox', name: 'Mail' }]);
  assert.equal(page.nextCursor, 'third');
  const selection = await run('connect', 'mail');
  assert.equal(selection.status, 'choose');
  assert.deepEqual(selection.choices, choices);
  assert.deepEqual(await run('connect', 'mail', '--choice', 'existing', '--no-open'), {
    connectionId: 'mail',
    status: 'authorizing',
    flowId: flow.flowId,
    expiresAt: flow.expiresAt,
  });
  const status = await run('status', 'mail', '--flow', flow.flowId);
  assert.deepEqual(status.flow, { flowId: flow.flowId, status: 'continue' });
  await assert.rejects(run('webhook-url', 'mail', '--reveal'), { stderr: /No receiving URL/ });
  await run('disconnect', 'mail');
  item.presentation.nativeOnly = true;
  await assert.rejects(run('connect', 'mail'), { stderr: /desktop app/ });
  assert.deepEqual(actions, [
    ['discover', 'Mail', 'second', 'deferred'],
    ['start', 'mail', undefined],
    ['start', 'mail', 'existing'],
    ['status', flow.flowId],
    ['disconnect', 'mail'],
  ]);
});
