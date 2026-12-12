import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { hubConnectorExtension, startHubConnector } from '../extension.mjs';

import { parseHubPairingUri } from '../../../packages/secure-transport/dist/index.js';

const request = {
  scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
  principalId: 'owner',
};

import { transportFixture } from '../../transport-fixture.mjs';

test('standalone manifest exports the extension and pins both desktop resources', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const { ui } = manifest.hhPlugin;
  assert.equal(hubConnectorExtension.manifest.version, manifest.version);
  assert.equal(manifest.hhPlugin.export, 'hubConnectorExtension');
  assert.deepEqual(
    ui.files.map((file) => file.path),
    ['index.js', 'style.css'],
  );
  for (const { path, sha256 } of ui.files) {
    const bytes = await readFile(new URL('../ui/' + path, import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
  }
});

test('requires the Runtime transport even with an injected local credential', async () => {
  await assert.rejects(
    startHubConnector({ relayUrl: 'https://relay.example', token: 'unused' }),
    /Update Runtime/,
  );
});

test('native and Web invitations share a single ticket and a persistent private host key', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'hub-plugin-'));
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  const hostToken = randomBytes(24).toString('hex');
  const relayUrl = 'http://127.0.0.1:' + relay.address().port;
  const options = {
    remoteTransport: transportFixture(stateDir),
    relayUrl,
    hostToken,
    hostName: 'Demo',
  };
  let connector;
  t.after(async () => {
    connector?.close();
    for (const socket of relay.clients) socket.terminate();
    relay.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const opened = once(relay, 'connection');
  connector = await startHubConnector({ ...options, clientAppUrl: 'https://app.example/demo/' });
  const [, req] = await opened;
  assert.equal(req.headers.authorization, 'Bearer ' + hostToken);
  assert.ok(!req.url.includes(hostToken));
  const first = await connector.createHubPairInvite(options.remoteTransport);
  assert.match(first.pairingUri, /^hhpair:\/\/v1\?d=/);
  assert.ok(first.pairUrl.startsWith('https://app.example/demo/#/pair?d='));
  for (const url of [first.pairUrl, first.pairingUri])
    assert.deepEqual(parseHubPairingUri(url, { allowInsecureLoopbackHttp: true }), first.invite);
  assert.ok(!JSON.stringify(first).includes(hostToken));
  assert.match(first.qrDataUrl, /^data:image\/png;base64,/);
  assert.equal((await stat(join(stateDir, 'host-identity.json'))).mode & 0o777, 0o600);
  connector.close();
  connector = await startHubConnector(options);
  const second = await connector.createHubPairInvite(options.remoteTransport);
  assert.equal(second.invite.hostId, first.invite.hostId);
  assert.equal(second.pairUrl, null);
  assert.notEqual(second.invite.pairCode, first.invite.pairCode);
  assert.match(second.qrDataUrl, /^data:image\/png;base64,/);
});

test('private registration credential survives restart and 401 has a useful diagnostic', async (t) => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const root = await mkdtemp(join(tmpdir(), 'hub-credential-'));
  const env = {
    HH_DEV_DATA_ROOT: process.env.HH_DEV_DATA_ROOT,
  };
  process.env.HH_DEV_DATA_ROOT = root;
  const server = createServer((req, res) => res.writeHead(401).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const routes = new Map();
  const api = { request, http: { register: ({ path, handle }) => routes.set(path, handle) } };
  let instance;
  t.after(async () => {
    await instance?.stop();
    server.close();
    server.closeAllConnections();
    for (const [key, value] of Object.entries(env))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  });
  instance = await hubConnectorExtension.create(api);
  const hostToken = randomBytes(24).toString('hex');
  const relayUrl = 'http://127.0.0.1:' + server.address().port;
  const connect = await routes.get('/connect')({
    remoteTransport: transportFixture(root),
    body: { relayUrl, hostToken },
  });
  assert.equal(connect.body.ok, true);
  const [scope] = await readdir(join(root, 'secure-transport'));
  const tokenFile = join(root, 'secure-transport', scope, 'host-token.json');
  assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(tokenFile)).hostToken, hostToken);
  let status;
  for (let i = 0; i < 100; i++) {
    status = (await routes.get('/status')()).body.status;
    if (status.lastError) break;
    await delay(10);
  }
  assert.match(status.lastError, /HTTP 401/);
  assert.ok(!JSON.stringify(status).includes(hostToken));
  await instance.stop();
  instance = await hubConnectorExtension.create(api);
  assert.equal((await routes.get('/status')()).body.status.hasHostToken, true);
});
