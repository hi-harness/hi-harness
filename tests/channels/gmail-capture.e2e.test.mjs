import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startIngestionService } from '../../apps/runtime-service/dist/index.js';
import { createIngestionClient } from '../../packages/client-sdk/dist/index.js';
import {
  createGmailChannel,
  createGoogleOAuthProvider,
  gmailReadScope,
} from '../../plugins/channels/gmail/dist/index.js';
import { createCredentialBroker } from '../../packages/credentials/dist/index.js';

const context = {
  scope: { tenantId: 'local', accountId: 'gmail-test', agentId: 'default' },
  principalId: 'u',
  requestId: 'r',
  traceId: 't',
};
async function fixture(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      await handler(req, res, Buffer.concat(chunks).toString());
    } catch (error) {
      res.writeHead(500);
      res.end();
      throw error;
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    endpoints: {
      authorization: `${base}/authorize`,
      token: `${base}/token`,
      revoke: `${base}/revoke`,
      api: `${base}/api/`,
    },
  };
}
const json = (res, value, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};
function secrets() {
  const values = new Map();
  return {
    values,
    read: async (key) => values.get(key) ?? null,
    write: async (key, value) => {
      values.set(key, value);
    },
    delete: async (key) => {
      values.delete(key);
    },
  };
}

const mail = (id) => ({
  id,
  threadId: 'thread',
  internalDate: '1793318400000',
  labelIds: ['INBOX'],
  payload: {
    mimeType: 'multipart/alternative',
    headers: [
      { name: 'Subject', value: 'Synthetic email' },
      { name: 'From', value: 'test@example.invalid' },
    ],
    parts: [
      { mimeType: 'text/plain', body: { data: Buffer.from('Hello Gmail').toString('base64url') } },
      { mimeType: 'text/html', body: { attachmentId: 'body-html' } },
    ],
  },
});

test('a user connects Gmail and a matching message is handed to the selected Goal', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-gmail-handoff-'));
  const server = await fixture(t, (req, res) => {
    if (req.url === '/token')
      return json(res, {
        access_token: 'fixture-token',
        refresh_token: 'fixture-refresh',
        expires_in: 3600,
        scope: gmailReadScope,
        token_type: 'Bearer',
      });
    assert.equal(req.headers.authorization, 'Bearer fixture-token');
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === '/api/profile')
      return json(res, { emailAddress: 'fixture@example.invalid', historyId: '123' });
    if (url.pathname === '/api/messages') return json(res, { messages: [{ id: 'm1' }] });
    if (url.pathname === '/api/messages/m1') return json(res, mail('m1'));
    if (url.pathname === '/api/messages/m1/attachments/body-html')
      return json(res, { data: Buffer.from('<p>Hello Gmail</p>').toString('base64url') });
    if (url.pathname === '/api/history') return json(res, { historyId: '123' });
    assert.fail('unexpected Gmail request');
  });
  const broker = createCredentialBroker({
    secrets: secrets(),
    providers: [createGoogleOAuthProvider({ clientId: 'desktop-client' }, server.endpoints)],
  });
  const reference = broker.reference(context, 'gmail', 'gmail-local');
  const accepted = [];
  const service = await startIngestionService({
    dataDirectory: directory,
    context,
    token: 'fixture-gateway-token'.repeat(4),
    gateway: { host: '127.0.0.1', port: 0 },
    snapshot: {
      routing_rules: [
        {
          target: { type: 'goal_session', id: 'mail-goal' },
          description: 'Mail test',
          progress: '',
          todo: [],
        },
      ],
      subscriptions: { subscribed: [], available: [] },
      user_profile: '',
    },
    provider: {
      evaluate: async ({ questions }) => Object.fromEntries(questions.map(({ id }) => [id, 'do'])),
    },
    channels: [
      {
        connectionId: 'gmail-local',
        syncGroups: [{ id: 'default', sourceIds: ['gmail'] }],
        plugin: createGmailChannel({
          accessToken: (force) => broker.accessToken(context, reference, force),
          initialAfter: '2026-10-01T00:00:00Z',
          labelId: 'INBOX',
          endpoints: server.endpoints,
        }),
      },
    ],
    authorization: {
      begin: (ctx, id) => broker.beginAuthorization(ctx, { provider: 'gmail', connectionId: id }),
      status: async (_ctx, id) => broker.flowStatus(id),
      revoke: (ctx) => broker.revoke(ctx, reference),
    },
    receiver: {
      async accept(_ctx, delivery) {
        accepted.push(delivery);
        return { batch_id: delivery.deliveryId, status: 'accepted' };
      },
    },
  });
  t.after(async () => {
    await service.stop();
    await broker.close();
    await rm(directory, { recursive: true, force: true });
  });
  const client = createIngestionClient({
    url: service.url,
    token: 'fixture-gateway-token'.repeat(4),
  });
  const flow = await client.authorize('gmail-local');
  const authorization = new URL(flow.authorizationUrl);
  const callback = new URL(authorization.searchParams.get('redirect_uri'));
  callback.search = new URLSearchParams({
    state: authorization.searchParams.get('state'),
    code: 'fixture-code',
  });
  assert.equal((await fetch(callback)).status, 200);
  assert.equal((await client.authorizationStatus(flow.flowId)).status, 'ready');
  await client.connect('gmail-local');
  await client.sync('gmail-local');
  let record;
  for (let i = 0; i < 160; i++) {
    record = (await client.events({ limit: 10 })).items[0];
    if (record?.delivery?.status === 'accepted') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(record.delivery.status, 'accepted');
  assert.equal(accepted.length, 1);
  assert.deepEqual(accepted[0].target, { type: 'goal_session', id: 'mail-goal' });
  assert.match(JSON.stringify(accepted[0].batch.events[0].event.body), /Hello Gmail/);
});
