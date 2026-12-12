import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import test from 'node:test';
import WebSocket from 'ws';
import QRCode from 'qrcode';
import { ensureLocalTls, loadTlsFromPaths } from '../tls.mjs';
import { directLanExtension, normalizeSettings, startDirectLanServer } from '../extension.mjs';
import {
  createHubRelayChannel,
  createSecureTransport,
  parseHubPairingUri,
  generateIdentity,
  pairDevice,
} from '../../../packages/secure-transport/dist/index.js';

const owner = {
  scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
  principalId: 'owner',
};

import { transportFixture } from '../../transport-fixture.mjs';

test('Direct manifest, desktop integrity and installable package', async () => {
  const root = new URL('../', import.meta.url);
  const pkg = JSON.parse(await readFile(new URL('package.json', root)));
  assert.equal(pkg.name, '@justfeng/hi-harness-direct-plugin');
  assert.equal(pkg.hhPlugin.export, 'directLanExtension');
  assert.equal(pkg.version, directLanExtension.manifest.version);
  assert.equal(directLanExtension.manifest.id, 'direct-lan-connector');
  for (const { path, sha256 } of pkg.hhPlugin.ui.files) {
    const bytes = await readFile(new URL('ui/' + path, root));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
  }
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root }));
  for (const name of [
    'extension.mjs',
    'tls.mjs',
    'x509.mjs',
    'vendor/transport.js',
    'ui/index.js',
    'ui/style.css',
  ])
    assert.ok(pack.files.some((f) => f.path === name));
});

test('Direct migrates saved settings after enablement and applies HTTPS, PEM and proxy changes', async (t) => {
  const root = await mkdtemp(tmpdir() + '/hh-direct-');
  const env = {
    HH_DEV_DATA_ROOT: process.env.HH_DEV_DATA_ROOT,
  };
  let instance;
  t.after(async () => {
    for (const [key, value] of Object.entries(env))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await instance?.stop();
    await rm(root, { recursive: true, force: true });
  });
  process.env.HH_DEV_DATA_ROOT = root;
  const remoteTransport = transportFixture(root);

  const routes = new Map();
  const saved = { bindHost: '127.0.0.1', port: 0, hostName: 'Studio', clientAppUrl: '' };
  let enabled = false;
  const reads = [];
  const writes = [];
  instance = await directLanExtension.create({
    request: owner,
    http: {
      register: ({ method, path, handle }) =>
        routes.set(method + ' ' + path, (input) => handle({ ...input, remoteTransport })),
    },
    storage: {
      get(id) {
        reads.push(id);
        if (!enabled) throw new Error('Plugin is not enabled');
        return Promise.resolve({ revision: 7, value: saved });
      },
      put(input) {
        writes.push(input);
        if (!enabled) throw new Error('Plugin is not enabled');
        return Promise.resolve({ revision: 8, value: input.value });
      },
    },
  });
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
  enabled = true;

  const status = routes.get('GET /status');
  const results = await Promise.all([status(), status()]);
  const migrated = {
    ...saved,
    mode: 'https',
    origin: '',
    tlsSource: 'local',
    certPath: '',
    keyPath: '',
  };
  for (const result of results) assert.deepEqual(result.body.status.settings, migrated);
  const next = { ...migrated, hostName: 'Office' };
  const connected = await routes.get('POST /connect')({ body: next });
  assert.equal(connected.body.ok, true, connected.body.message);
  assert.deepEqual(writes, [{ id: 'direct-lan-settings', expectedRevision: 7, value: next }]);
  assert.deepEqual((await status()).body.status.settings, next);
  assert.deepEqual(reads, ['direct-lan-settings']);
  const generated = await routes.get('POST /tls-generate')({
    body: {
      origin: 'direct.example:8443',
      bindHost: '127.0.0.1',
      port: 0,
      hostName: 'Custom',
    },
  });
  assert.equal(generated.body.ok, true, generated.body.message);
  assert.equal(generated.body.certInfo.san, 'DNS:direct.example');
  const { status: running } = generated.body;
  assert.equal(running.directUrl, 'https://direct.example:8443');
  assert.equal(running.hostName, 'Custom');
  assert.match(running.listenAddress, /^https:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(running.tlsFingerprintSha256, generated.body.certInfo.spkiFingerprintSha256);
  const pem = await ensureLocalTls(root + '/own', 'direct.example');
  const other = await ensureLocalTls(root + '/other', 'other.example');
  const certPem = String(pem.certPem),
    keyPem = String(pem.keyPem);
  const upload = (body) => routes.get('POST /tls')({ body: { certPem, keyPem, ...body } });
  assert.equal((await upload({ origin: 'other.example' })).body.code, 'tls_host_mismatch');
  assert.equal((await upload({ keyPem: String(other.keyPem) })).body.code, 'tls_key_mismatch');
  assert.equal((await upload({ certPem: 'x'.repeat(65537) })).body.code, 'tls_invalid');
  assert.equal((await status()).body.status.tlsFingerprintSha256, running.tlsFingerprintSha256);
  const imported = (await upload({ certPem: certPem + String(pem.caCertPem) })).body;
  assert.equal(imported.ok, true, imported.message);
  assert.equal(imported.status.certInfo.source, 'imported');
  assert.equal(imported.status.hasLocalCa, false);
  assert.equal(imported.status.tlsFingerprintSha256, null);
  const verifyServing = async (settings) => {
    const response = await new Promise((resolve, reject) => {
      request(
        settings.listenAddress + '/healthz',
        {
          ca: pem.caCertPem,
          servername: 'direct.example',
          agent: false,
        },
        resolve,
      )
        .on('error', reject)
        .end();
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.socket.getPeerCertificate().fingerprint256, pem.info.fingerprint256);
    response.resume();
  };
  await verifyServing(imported.status);
  assert.equal(imported.status.certInfo.spkiFingerprintSha256, pem.spkiFingerprintSha256);
  assert.ok(!JSON.stringify([writes, imported]).includes('PRIVATE KEY'));
  const paths = {
    certPath: root + '/own/cert.pem',
    keyPath: root + '/own/key.pem',
    tlsSource: 'paths',
  };
  await assert.rejects(loadTlsFromPaths(paths.certPath, paths.keyPath, 'wrong.example'), {
    code: 'tls_host_mismatch',
  });
  const configure = (body) => routes.get('POST /configure')({ body });
  const fromPaths = (await configure(paths)).body.status;
  assert.equal(fromPaths.certInfo.source, 'paths');
  await verifyServing(fromPaths);
  const proxy = (await configure({ mode: 'http', origin: 'https://proxy.example' })).body.status;
  assert.equal(proxy.hostId, running.hostId);
  assert.match(proxy.listenAddress, /^http:\/\/127\.0\.0\.1:/);
  assert.equal((await fetch(proxy.listenAddress + '/ca.crt')).status, 404);
  assert.equal(
    (await (await fetch(proxy.listenAddress + '/healthz')).json()).hostId,
    running.hostId,
  );
  const { invite, pairingUri, qrDataUrl } = (await routes.get('POST /pair-invite')()).body;
  assert.equal(invite.relayUrl, undefined);
  assert.equal(invite.directUrl, 'https://proxy.example');
  assert.equal(invite.tlsFingerprintSha256, undefined);
  assert.deepEqual(parseHubPairingUri(pairingUri), invite);
  assert.equal(qrDataUrl, await QRCode.toDataURL(pairingUri, { width: 512, margin: 4 }));
  const occupied = createServer();
  await new Promise((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => occupied.close());
  const failed = await configure({ port: occupied.address().port });
  assert.equal(failed.body.code, 'EADDRINUSE');
  assert.equal((await status()).body.status.listenAddress, proxy.listenAddress);
  assert.deepEqual(writes.at(-1).value, proxy.settings);
  assert.equal((await fetch(proxy.listenAddress + '/healthz')).status, 200);
});

test(
  'trusted HTTPS/WSS direct pairing, profile, alias, JSON, binary, sync and revoke',
  { timeout: 10000 },
  async (t) => {
    const stateDir = await mkdtemp(tmpdir() + '/hh-direct-');
    const connector = await startDirectLanServer({
      stateDir,
      bindHost: '127.0.0.1',
      port: 0,
      hostName: 'Studio',
      clientAppUrl: 'https://app.example/',
      remoteTransport: transportFixture(stateDir, {
        request(method, path, body, input) {
          if (path === '/v1/chat/attachments')
            return { status: 200, headers: {}, bodyBase64: input.bodyBase64 };
          assert.equal(path, '/v1/tasks');
          return { body, agent: input.headers['X-Agent-Id'] };
        },
        openSync({ agentId, onEvent }) {
          onEvent({ type: 'ready', agentId });
          return { close() {} };
        },
      }),
    });
    t.after(async () => {
      await connector.close();
      await rm(stateDir, { recursive: true, force: true });
    });
    const { pairingUri, pairUrl, qrDataUrl, invite } = await connector.createDirectPairInvite(
      connector.host,
    );
    assert.equal(invite.transport, 'direct-e2ee');
    assert.equal(invite.relayUrl, undefined);
    assert.equal(invite.tlsFingerprintSha256, connector.spkiFingerprintSha256);
    assert.deepEqual(parseHubPairingUri(pairingUri), invite);
    assert.deepEqual(parseHubPairingUri(pairUrl), invite);
    assert.equal(qrDataUrl, await QRCode.toDataURL(pairUrl, { width: 512, margin: 4 }));
    const ca = await readFile(stateDir + '/tls/ca.crt');
    function send(path, body) {
      return new Promise((resolve, reject) => {
        const req = request(
          invite.directUrl + path,
          { ca, method: body ? 'POST' : 'GET' },
          async (res) => {
            assert.equal(res.headers['access-control-allow-origin'], '*');
            let data = '';
            for await (const chunk of res) data += chunk;
            if (res.statusCode !== 200)
              return reject(
                Object.assign(new Error(JSON.parse(data).error), { status: res.statusCode }),
              );
            resolve(path === '/ca.crt' ? data : JSON.parse(data));
          },
        );
        req.on('error', reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    }
    assert.equal(await send('/ca.crt'), String(ca));
    assert.equal((await send('/healthz')).hostId, invite.hostId);
    const channel = {
      exchange: (frame) => send('/v1/e2ee/rpc', frame),
      openStream(handlers) {
        const ws = new WebSocket(invite.directUrl.replace('https', 'wss') + '/v1/e2ee/stream', {
          ca,
        });
        ws.on('open', handlers.onOpen);
        ws.on('error', handlers.onError);
        ws.on('close', handlers.onClose);
        ws.on('message', (raw) => handlers.onFrame(JSON.parse(raw)));
        return { send: (frame) => ws.send(JSON.stringify(frame)), close: () => ws.close() };
      },
    };
    const options = {
      ...invite,
      channel,
      deviceIdentity: await generateIdentity(),
      agentId: 'second',
    };
    await pairDevice({ ...options, deviceName: 'Phone', deviceModel: 'Pixel 8' });
    const client = await createSecureTransport(options);
    t.after(() => client.close());
    const device = await connector.host.renameDevice(client.deviceId, 'Guest');
    assert.equal(device.deviceName, 'Phone');
    assert.equal(device.deviceModel, 'Pixel 8');
    await client.chat.request('/v1/client/device-profile', 'POST', { deviceName: 'New' });
    const [saved] = JSON.parse(await readFile(stateDir + '/trusted-devices.json'));
    assert.equal(saved.deviceName, 'New');
    assert.equal(saved.alias, 'Guest');
    assert.deepEqual(await client.chat.request('/v1/tasks', 'POST', { a: 1 }), {
      body: { a: 1 },
      agent: 'second',
    });
    assert.equal(
      (
        await client.requestRaw({
          method: 'POST',
          path: '/v1/chat/attachments',
          bodyBase64: 'AP8=',
          responseType: 'base64',
        })
      ).bodyBase64,
      'AP8=',
    );
    const ready = Promise.withResolvers(),
      closed = Promise.withResolvers();
    client.sync('cursor', { message: ready.resolve, error: ready.reject, close: closed.resolve });
    assert.deepEqual(await ready.promise, { type: 'ready', agentId: 'second' });
    await connector.host.revokeDevice(client.deviceId);
    await closed.promise;
    await assert.rejects(client.chat.request('/v1/tasks'), /untrusted_device/);
  },
);

test('external origins are HTTPS and independent of the listener', () => {
  assert.equal(
    normalizeSettings({ origin: 'direct.example', port: 7444 }).origin,
    'https://direct.example',
  );
  for (const origin of [
    '',
    'http://host.example',
    'https://user@host.example',
    'https://host.example/path',
    'https://host.example?token=x',
    'https://host.example#x',
    'https://0.0.0.0',
    'https://host.example:0',
  ]) {
    assert.throws(() => normalizeSettings({ mode: 'http', origin }));
  }
});

test(
  'Direct exposes one invitation and only direct RPC and sync endpoints',
  { timeout: 10000 },
  async (t) => {
    const stateDir = await mkdtemp(tmpdir() + '/hh-direct-');
    const connector = await startDirectLanServer({
      stateDir,
      bindHost: '127.0.0.1',
      port: 0,
      clientAppUrl: 'https://client.example/v4/',
      remoteTransport: transportFixture(stateDir, {
        request(method, path, body) {
          assert.equal(method, 'POST');
          assert.equal(path, '/v1/chat/messages');
          return { text: body.text };
        },
        openSync({ agentId, onEvent }) {
          onEvent({ type: 'ready', agentId });
          onEvent({ type: 'invalidate', cursor: 'private-cursor' });
          return { close() {} };
        },
      }),
    });
    t.after(async () => {
      await connector.close();
      await rm(stateDir, { recursive: true, force: true });
    });
    const ca = await readFile(stateDir + '/tls/ca.crt');
    const result = await connector.createDirectPairInvite(connector.host);
    const { invite, pairingUri, pairUrl, qrDataUrl } = result;
    assert.deepEqual(Object.keys(result).sort(), ['invite', 'pairUrl', 'pairingUri', 'qrDataUrl']);
    assert.ok(pairingUri.startsWith('hhpair://v1?d='));
    const data = pairingUri.split('=')[1];
    assert.equal(invite.directUrl, connector.directUrl);
    assert.equal(pairUrl, 'https://client.example/v4/#/pair?d=' + data);
    assert.deepEqual(parseHubPairingUri(pairUrl), invite);
    assert.equal(qrDataUrl, await QRCode.toDataURL(pairUrl, { width: 512, margin: 4 }));
    const { hostId, directUrl } = invite;
    const deviceIdentity = await generateIdentity(),
      deviceId = deviceIdentity.id;
    const wire = [];
    function send(path, body, method = body ? 'POST' : 'GET') {
      return new Promise((resolve, reject) => {
        const req = request(
          directUrl + path,
          { ca, method, headers: { 'Content-Type': 'application/json' } },
          async (res) => {
            let raw = '';
            for await (const chunk of res) raw += chunk;
            wire.push(raw);
            resolve({
              status: res.statusCode,
              origin: res.headers['access-control-allow-origin'],
              data: raw ? JSON.parse(raw) : null,
            });
          },
        );
        req.on('error', reject);
        const raw = body ? JSON.stringify(body) : undefined;
        if (raw) wire.push(raw);
        req.end(raw);
      });
    }
    const rpc = '/v1/e2ee/rpc';
    assert.equal((await send('/v1/relay/rpc', {})).status, 404);
    assert.equal((await send('/v1/relay/host-status?hostId=' + hostId)).status, 404);
    assert.equal((await send(rpc, null, 'OPTIONS')).status, 204);
    const url = directUrl.replace('https:', 'wss:') + '/v1/e2ee/stream';
    function rejectUpgrade(target) {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(target, { ca });
        ws.on('open', () => {
          ws.close();
          reject(new Error('Unexpected upgrade'));
        });
        ws.on('error', reject);
        ws.on('unexpected-response', (_, response) => {
          response.resume();
          resolve(response.statusCode);
        });
      });
    }
    assert.equal(await rejectUpgrade(url.replace('/e2ee/', '/relay/')), 404);
    const channel = createHubRelayChannel({
      hostId,
      directUrl,
      deviceId,
      async fetchImpl(target, init) {
        assert.equal(target, directUrl + rpc);
        const result = await send(rpc, JSON.parse(init.body), init.method);
        assert.equal(result.data.envelope, undefined);
        return Response.json(result.data, { status: result.status });
      },
      WebSocketImpl: class extends WebSocket {
        constructor(target) {
          assert.equal(target, url);
          super(target, { ca });
          this.on('message', (raw) => {
            assert.equal(JSON.parse(raw).envelope, undefined);
            wire.push(String(raw));
          });
        }
        send(raw) {
          wire.push(raw);
          return super.send(raw);
        }
      },
    });
    const options = { ...invite, channel, deviceIdentity, agentId: 'qa' };
    await pairDevice({ ...options, deviceName: 'Private phone' });
    const direct = parseHubPairingUri(pairUrl);
    await assert.rejects(
      pairDevice({
        ...direct,
        deviceIdentity,
        channel: {
          exchange: async (frame) => (await send('/v1/e2ee/rpc', frame)).data,
        },
      }),
      /invalid_or_expired_pair_code/,
    );
    const client = await createSecureTransport(options);
    t.after(() => client.close());
    const message = { text: 'Private message' };
    assert.deepEqual(await client.chat.request('/v1/chat/messages', 'POST', message), message);
    const synced = Promise.withResolvers(),
      closed = Promise.withResolvers();
    const events = [];
    client.sync('cursor', {
      message(event) {
        events.push(event);
        if (event.type === 'invalidate') synced.resolve();
      },
      error: synced.reject,
      close: closed.resolve,
    });
    await synced.promise;
    assert.deepEqual(events, [
      { type: 'ready', agentId: 'qa' },
      { type: 'invalidate', cursor: 'private-cursor' },
    ]);
    for (const secret of [
      invite.pairCode,
      'Private phone',
      message.text,
      'private-cursor',
      '/v1/chat/messages',
    ])
      assert.ok(!wire.join('').includes(secret));
    assert.equal(connector.host.listDevices()[0].online, true);
    await connector.host.revokeDevice(deviceId);
    await closed.promise;
    await assert.rejects(client.chat.request('/v1/chat/messages'), /untrusted_device/);
  },
);
