import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startIngestionService } from '../../apps/runtime-service/dist/index.js';
import { createGmailChannel } from '../../plugins/channels/gmail/dist/index.js';
import { createGatewayClient } from '../../packages/client-sdk/dist/index.js';

test('a Gmail send whose receipt is lost stays unconfirmed and is not sent again on reconnect', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'hh-gmail-delivery-'));
  const deliveries = [];
  const server = createServer(async (req, res) => {
    if (req.url.split('?')[0] === '/api/messages/send') {
      let body = '';
      for await (const chunk of req) body += chunk;
      deliveries.push(Buffer.from(JSON.parse(body).raw, 'base64url').toString());
      res.destroy(); // The remote accepted the message and lost its reply.
      return;
    }
    const path = req.url.split('?')[0];
    const responses = {
      '/api/profile': { emailAddress: 'owner@example.com', historyId: '10' },
      '/api/messages': { messages: [] },
      '/api/history': { historyId: '10' },
    };
    res.writeHead(responses[path] ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(responses[path] ?? {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let service;
  t.after(async () => {
    await service?.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const token = 'source-tools-integration-secret-token';
  const runtimeConfigPath = join(dataDirectory, 'profiles.json');
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({ profiles: [{ profileId: 'codex', kind: 'codex', cwd: dataDirectory }] }),
  );
  const scope = { tenantId: 'test', accountId: 'owner', agentId: 'default' };
  const options = {
    dataDirectory,
    token,
    runtimeConfigPath,
    context: { scope, principalId: 'owner', requestId: 'test', traceId: 'test' },
    gateway: { host: '127.0.0.1', port: 0 },
    channels: [
      {
        connectionId: 'mail',
        principalId: 'owner',
        scope,
        syncGroups: [{ id: 'default', sourceIds: ['gmail'] }],
        plugin: createGmailChannel({
          initialAfter: '2026-10-30T00:00:00Z',
          labelId: 'INBOX',
          endpoints: {
            api: base + '/api/',
            authorization: base + '/authorize',
            token: base + '/token',
            revoke: base + '/revoke',
          },
          accessToken: async () => 'fixture-access',
        }),
      },
    ],
  };
  const gateway = () => createGatewayClient({ baseUrl: service.url, token });
  service = await startIngestionService(options);
  await gateway().request('POST', '/v1/connections/mail/connect', {});
  const receipt = await gateway().request('POST', '/v1/runtime-tools/invoke', {
    name: 'connections_execute',
    callId: 'send-one',
    runId: 'mail-turn',
    input: {
      connectionId: 'mail',
      id: 'gmail_send',
      arguments: {
        to: ['recipient@example.com'],
        subject: '验收邮件',
        text: '验收成功',
      },
    },
  });
  assert.equal(receipt.output.error, 'unknown_outcome');
  await service.stop();
  service = await startIngestionService(options);
  await gateway().request('POST', '/v1/connections/mail/connect', {});
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0], /To: recipient@example.com/);
});
