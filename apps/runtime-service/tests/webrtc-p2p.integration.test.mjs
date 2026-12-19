import '../../../scripts/dev/distribution.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { directChannel } from '../../../tests/support/direct-channel.mjs';
import { readConfig, startRuntimeService } from '../dist/index.js';
import { startHubRelayServer } from '../../../apps/hub/dist/index.js';
import { createDebugExecution, debugContext } from '../../../packages/conversations/dist/debug.js';
import {
  clearIceServerCache,
  createEncryptedTransport,
  createNodeWebRtcPeerFactory,
  generateIdentity,
  pairEncryptedDevice,
} from '@hi-harness/secure-transport';

test('Hub P2P config parsing validates HH_HUB_P2P_ENABLED and HH_HUB_ICE_SERVERS', () => {
  assert.throws(() => readConfig({ HH_HUB_P2P_ENABLED: 'maybe' }));
  assert.throws(() => readConfig({ HH_HUB_ICE_SERVERS: 'http://bad.example' }));
  const parsed = readConfig(
    {
      HH_HUB_RELAY_URL: 'https://relay.example',
      HH_HUB_P2P_ENABLED: 'false',
      HH_HUB_ICE_SERVERS: 'stun:stun.example.com:3478',
    },
    { version: 1 },
  );
  assert.equal(parsed.gateway.hubAccess.p2pEnabled, false);
  assert.deepEqual(parsed.gateway.hubAccess.iceServers, [{ urls: 'stun:stun.example.com:3478' }]);
});

test(
  'Runtime + Hub real WebRTC P2P upgrade, direct->hub->p2p transition, live p2pEnabled toggle, hub.json persistence & revocation',
  { timeout: 30000 },
  async (t) => {
    clearIceServerCache();
    const dir = await mkdtemp(join(tmpdir(), 'hh-p2p-rt-'));
    const hostToken = randomBytes(32).toString('hex');
    const wireFrames = [];
    const relay = await startHubRelayServer({
      host: '127.0.0.1',
      port: 0,
      onWireFrame: (kind, text) => wireFrames.push([kind, text]),
    });

    const originalCAs = getCACertificates();
    let service;
    const clients = [];
    t.after(async () => {
      for (const c of clients) c.close();
      setDefaultCACertificates(originalCAs);
      await service?.stop();
      await relay.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    });

    const config = readConfig(
      {},
      {
        version: 1,
        logLevel: 'silent',
        storage: { dataRoot: dir },
        accounts: [{ tenantId: 'local', accountId: 'local-user', token: hostToken }],
        gateway: {
          host: '127.0.0.1',
          port: 0,
          hubAccess: {
            enabled: true,
            relayUrl: relay.url,
            relayToken: relay.hostToken,
            allowInsecureLoopbackHttp: true,
          },
        },
        agent: { config: { workspaceRoot: join(dir, 'agents') } },
      },
    );

    async function startService() {
      service = await startRuntimeService(config, {
        context: debugContext,
        discoverLocalIps: () => [],
        createExecution: ({ storage }) => createDebugExecution(storage, 0),
      });
      for (let i = 0; i < 200 && !service.hubAccess.getStatus().connected; i++) await delay(10);
      assert.equal(service.hubAccess.getStatus().connected, true);
    }
    await startService();

    async function api(bearer, path, body, expected = 200) {
      const res = await fetch(service.url + '/v1/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: 'Bearer ' + bearer,
          'x-hh-host-credential': hostToken,
          'content-type': 'application/json',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(res.status, expected, path);
      return res.json();
    }

    const owner = await api(hostToken, 'auth/register', {
      username: 'p2p-owner@example.com',
      password: randomBytes(24).toString('hex'),
    });

    // Enable Direct access as well so we can test direct-e2ee -> hub -> p2p-webrtc transition!
    await api(owner.token, 'direct-access/settings', {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
    });
    setDefaultCACertificates([
      ...originalCAs,
      await readFile(join(dir, 'auth', 'direct-access', 'tls-cert.pem'), 'utf8'),
    ]);

    const peerFactory = createNodeWebRtcPeerFactory();

    // 1. Pair client A via Hub and connect with WebRTC P2P enabled.
    const hubTicket = await api(owner.token, 'devices/pairing', { transport: 'hub' });
    const idA = await generateIdentity();
    const pairedA = await pairEncryptedDevice(hubTicket.pairingUri, {
      deviceIdentity: idA,
      deviceName: 'P2P Laptop',
      allowInsecureLoopbackHttp: true,
    });
    const clientA = await createEncryptedTransport({
      ...pairedA,
      deviceIdentity: idA,
      allowInsecureLoopbackHttp: true,
      p2p: { peerFactory, iceServers: [], retryDelayMs: 60_000 },
    });
    clients.push(clientA);

    assert.equal(await clientA.upgradeP2p(), true, 'Client A should upgrade to WebRTC P2P');
    assert.equal(clientA.transportKind, 'p2p-webrtc');

    // Verify business RPC + attachment transfer over P2P sends ZERO frames through Hub!
    const framesBefore = wireFrames.length;
    const sessionA = await clientA.request('/v1/auth/session');
    assert.equal(sessionA.account.accountId, owner.account.accountId);
    const bytes = randomBytes(64 * 1024).toString('base64');
    const uploaded = await clientA.raw({
      method: 'POST',
      path: '/v1/chat/attachments',
      bodyBase64: bytes,
      headers: { 'X-Attachment-Name': 'p2p.bin' },
    });
    assert.equal(uploaded.status, 201);
    const { attachmentId } = JSON.parse(uploaded.bodyText);
    const downloaded = await clientA.raw({
      method: 'GET',
      path: '/v1/chat/attachments/' + attachmentId + '/content',
      responseType: 'base64',
    });
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.bodyBase64, bytes);
    assert.equal(wireFrames.length, framesBefore, 'Zero Hub frames after P2P upgrade');

    // 2. Pair client B via Direct E2EE, add Hub route, disable Direct -> transitions direct-e2ee -> hub -> p2p-webrtc!
    const directTicket = await api(owner.token, 'devices/pairing', { transport: 'direct-e2ee' });
    const idB = await generateIdentity();
    const pairedB = await pairEncryptedDevice(directTicket.pairingUri, {
      deviceIdentity: idB,
      deviceName: 'Direct-to-P2P',
      directChannel,
      allowInsecureLoopbackHttp: true,
    });
    const clientB = await createEncryptedTransport({
      ...pairedB,
      deviceIdentity: idB,
      directChannel,
      allowInsecureLoopbackHttp: true,
      p2p: { peerFactory, iceServers: [], retryDelayMs: 60_000 },
    });
    clients.push(clientB);
    const sessionB = await clientB.request('/v1/auth/session');
    assert.equal(clientB.transportKind, 'direct-e2ee');
    clientB.addRoutes(sessionB.encryptedRoutes);

    const bUpgradedToP2p = Promise.withResolvers();
    clientB.onTransportChange((kind) => {
      if (kind === 'p2p-webrtc') bUpgradedToP2p.resolve(kind);
    });

    // Disable Direct listener -> Client B switches to Hub and automatically upgrades to WebRTC P2P!
    await api(owner.token, 'direct-access/settings', { enabled: false });
    assert.equal((await clientB.request('/v1/me')).accountId, owner.account.accountId);
    assert.equal(await bUpgradedToP2p.promise, 'p2p-webrtc');
    assert.equal(clientB.transportKind, 'p2p-webrtc');

    // 3. Re-enable Direct and test live p2pEnabled: false toggle closes active P2P peers immediately
    //    while keeping Hub & Direct working, and persists p2pEnabled + iceServers across Hub saves & restart!
    await api(owner.token, 'direct-access/settings', {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
    });
    const aDemoted = Promise.withResolvers();
    clientA.onTransportChange((kind) => {
      if (kind === 'hub') aDemoted.resolve(kind);
    });
    const updatedStatus = await api(owner.token, 'direct-access/settings', {
      hub: { p2pEnabled: false, iceServers: ['stun:stun.example.com:3478'] },
    });
    assert.equal(updatedStatus.hub.p2pEnabled, false);
    assert.deepEqual(updatedStatus.hub.iceServers, ['stun:stun.example.com:3478']);
    assert.equal(
      await aDemoted.promise,
      'hub',
      'Disabling p2pEnabled must immediately close active P2P peers',
    );
    assert.equal(
      await clientA.upgradeP2p(),
      false,
      'P2P offers must be rejected while p2pEnabled is false',
    );

    // Subsequent Hub save must preserve p2pEnabled & iceServers in hub.json!
    await api(owner.token, 'direct-access/settings', { hub: { enabled: true } });
    const afterSave = await api(owner.token, 'direct-access/status');
    assert.equal(afterSave.hub.p2pEnabled, false);
    assert.deepEqual(afterSave.hub.iceServers, ['stun:stun.example.com:3478']);

    // Restart Runtime and verify hub.json restored p2pEnabled & iceServers!
    await service.stop();
    await startService();
    const afterRestart = await api(owner.token, 'direct-access/status');
    assert.equal(afterRestart.hub.p2pEnabled, false);
    assert.deepEqual(afterRestart.hub.iceServers, ['stun:stun.example.com:3478']);

    // Re-enable P2P, upgrade client A again, then revoke device A -> active P2P closes & reconnects rejected!
    await api(owner.token, 'direct-access/settings', {
      hub: { p2pEnabled: true, iceServers: [] },
    });
    const clientA2 = await createEncryptedTransport({
      ...pairedA,
      deviceIdentity: idA,
      allowInsecureLoopbackHttp: true,
      p2p: { peerFactory, iceServers: [], retryDelayMs: 60_000 },
    });
    clients.push(clientA2);
    assert.equal(await clientA2.upgradeP2p(), true);
    assert.equal(clientA2.transportKind, 'p2p-webrtc');

    const revokeRes = await api(owner.token, 'devices/' + sessionA.device.deviceId + '/revoke', {});
    assert.equal(revokeRes.revoked, true);
    await assert.rejects(clientA2.request('/v1/me'), /device_revoked|untrusted_device|401/);

    // Verify client B remains unaffected after revoking device A!
    assert.equal((await clientB.request('/v1/me')).accountId, owner.account.accountId);
  },
);
