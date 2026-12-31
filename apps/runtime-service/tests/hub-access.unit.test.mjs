import '../../../scripts/dev/distribution.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, stat, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { createDecipheriv, createHash, randomBytes, X509Certificate } from 'node:crypto';
import { get as httpsGet } from 'node:https';
import forge from 'node-forge';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { directChannel } from '../../../tests/support/direct-channel.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { readConfig, startRuntimeService } from '../dist/index.js';
import { startHubRelayServer } from '../../../apps/hub/dist/index.js';
import { createDebugExecution, debugContext } from '../../../packages/conversations/dist/debug.js';
import {
  createSecureTransport,
  createEncryptedTransport,
  generateIdentity,
  parseHubPairingUri,
  createHubRelayChannel,
  pairDevice,
} from '@hi-harness/secure-transport';

test('Hub config requires a secure relay by default and honors explicit disable', () => {
  assert.throws(() => readConfig({ HH_HUB_RELAY_URL: 'http://127.0.0.1:1234' }));
  assert.throws(() => readConfig({ HH_HUB_ACCESS_ENABLED: 'true' }));
  assert.equal(
    readConfig(
      { HH_HUB_ACCESS_ENABLED: '0' },
      { version: 1, gateway: { hubAccess: { relayUrl: 'https://relay.example' } } },
    ).gateway.hubAccess.enabled,
    false,
  );
});
test('Hub transport policy applies to saved settings without enabling or disabling access', () => {
  const file = {
    version: 1,
    gateway: { hubAccess: { forceRelay: true, stunUrl: 'stun:stun.example.com:3478' } },
  };
  assert.deepEqual(readConfig({}, file).gateway.hubAccess, file.gateway.hubAccess);
  assert.deepEqual(
    readConfig({ HH_HUB_FORCE_RELAY: '0', HH_HUB_STUN_URL: 'stun:[::1]:3478' }, file).gateway
      .hubAccess,
    { forceRelay: false, stunUrl: 'stun:[::1]:3478' },
  );
  assert.deepEqual(readConfig({ HH_HUB_FORCE_RELAY: 'true' }).gateway.hubAccess, {
    forceRelay: true,
  });
  assert.deepEqual(
    readConfig({ HH_HUB_ACCESS_ENABLED: 'false', HH_HUB_STUN_URL: 'stun:192.0.2.1' }).gateway
      .hubAccess,
    { enabled: false, stunUrl: 'stun:192.0.2.1' },
  );
  assert.throws(() => readConfig({ HH_HUB_FORCE_RELAY: 'maybe' }), /HH_HUB_FORCE_RELAY/);
  assert.throws(
    () => readConfig({}, { version: 1, gateway: { hubAccess: { forceRelay: 'false' } } }),
    /gateway\.hubAccess\.forceRelay/,
  );
  for (const stunUrl of ['turn:example.com', 'stun:example.com:65536', 'stun:secret@example.com']) {
    assert.throws(
      () => readConfig({ HH_HUB_STUN_URL: stunUrl }),
      (error) => error.message.includes('HH_HUB_STUN_URL') && !error.message.includes(stunUrl),
    );
    assert.throws(
      () => readConfig({}, { version: 1, gateway: { hubAccess: { stunUrl } } }),
      /gateway\.hubAccess\.stunUrl/,
    );
  }
});
test(
  'Runtime restricted Gateway, device persistence, attachment bytes, sync and revocation',
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-hub-'));
    const token = randomBytes(32).toString('hex');
    const frames = [];
    const relay = await startHubRelayServer({
      host: '127.0.0.1',
      port: 0,
      onWireFrame: (_, text) => frames.push(text),
    });
    let service, client;
    t.after(async () => {
      client?.close();
      await service?.stop();
      await relay.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    const config = readConfig(
      {
        HH_HUB_RELAY_URL: relay.url,
        HH_HUB_RELAY_TOKEN: relay.hostToken,
        HH_HUB_ACCESS_ENABLED: 'true',
      },
      {
        version: 1,
        logLevel: 'silent',
        gateway: { port: 0, hubAccess: { allowInsecureLoopbackHttp: true } },
        storage: { dataRoot: dir },
        accounts: [{ tenantId: 'local', accountId: 'local-user', token }],
        agent: { config: { workspaceRoot: join(dir, 'agents') } },
      },
    );
    async function start() {
      service = await startRuntimeService(config, {
        context: debugContext,
        createExecution: ({ storage }) => createDebugExecution(storage, 0),
      });
      const hub = service.hubAccess;
      for (let i = 0; i < 200 && !hub.getStatus().connected; i++) await delay(10);
      assert.equal(hub.getStatus().connected, true);
      return hub;
    }
    await start();
    const api = async (path, body, bearer = token, manage = true, status = 200) => {
      const res = await fetch(service.url + '/v1/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: 'Bearer ' + bearer,
          ...(manage ? { 'x-hh-host-credential': token } : {}),
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, status, path);
      return res.json();
    };
    const issue = 'devices/pairing';
    const viaRelay = { transport: 'hub' };
    const readInvite = ({ pairingUri }) =>
      parseHubPairingUri(pairingUri, { allowInsecureLoopbackHttp: true });
    const directPair = { transport: 'direct-e2ee' };
    const list = 'devices';
    await api(issue, viaRelay, token, true, 403);
    const register = async (name) =>
      (
        await api('auth/register', {
          username: name + '@example.com',
          password: randomBytes(24).toString('hex'),
        })
      ).token;
    const owner = await register('one');
    const other = await register('two');
    const main = await api('conversations/main', undefined, owner);
    await api(issue, viaRelay, owner, false, 403);
    const invite = readInvite(await api(issue, viaRelay, owner));
    assert.equal(invite.transport, 'hub');
    assert.equal(invite.relayUrl, relay.url);
    const otherInvite = readInvite(await api(issue, viaRelay, other));
    await api('devices/pairing/clear', {}, other);
    const storage = join(dir, 'auth', 'remote-hosts', 'builtin');
    await mkdir(join(storage, 'bindings.json'));
    const failed = await generateIdentity();
    const channelFor = (id) =>
      createHubRelayChannel({ ...invite, allowInsecureLoopbackHttp: true, deviceId: id });
    await assert.rejects(
      pairDevice({ ...otherInvite, deviceIdentity: failed, channel: channelFor(failed.id) }),
      /invalid_or_expired_pair_code/,
    );
    const failureInvite = readInvite(await api(issue, viaRelay, other));
    await assert.rejects(
      pairDevice({ ...failureInvite, deviceIdentity: failed, channel: channelFor(failed.id) }),
    );
    assert.deepEqual((await api('devices', undefined, other)).items, []);
    await rm(join(storage, 'bindings.json'), { recursive: true });

    const deviceIdentity = await generateIdentity();
    const channel = createHubRelayChannel({
      ...invite,
      allowInsecureLoopbackHttp: true,
      deviceId: deviceIdentity.id,
    });
    const options = { ...invite, deviceIdentity, channel };
    await pairDevice(options);
    const [grant] = (await api('devices', undefined, owner)).items;
    assert.equal(grant.grantSource, 'pairing');
    assert.deepEqual((await api(list, undefined, other)).items, []);
    const rename = 'devices/' + grant.deviceId + '/rename';
    const params = { deviceId: grant.deviceId, alias: 'My device' };
    assert.equal((await api(rename, params, other)).device, false);
    assert.equal((await api(rename, params, owner)).device.alias, params.alias);
    assert.equal((await api('devices/' + grant.deviceId + '/revoke', {}, other)).revoked, false);
    for (const file of ['host.json', 'bindings.json'])
      assert.equal((await stat(join(storage, file))).mode & 0o777, 0o600);
    const snapshot = await readFile(join(storage, 'bindings.json'), 'utf8');
    assert.ok(!snapshot.includes(deviceIdentity.signPublic));
    // Even access to the host key and the decrypted metadata must not yield a bearer.
    const { identity, key } = JSON.parse(await readFile(join(storage, 'host.json'), 'utf8'));
    const { iv, tag, data } = JSON.parse(snapshot);
    const decrypt = createDecipheriv(
      'aes-256-gcm',
      Buffer.from(key, 'base64url'),
      Buffer.from(iv, 'base64url'),
    );
    decrypt.setAAD(
      Buffer.from(JSON.stringify(['remote-v1', identity.signPublic, identity.dhPublic])),
    );
    decrypt.setAuthTag(Buffer.from(tag, 'base64url'));
    const [record] = JSON.parse(
      Buffer.concat([decrypt.update(Buffer.from(data, 'base64url')), decrypt.final()]).toString(),
    );
    assert.equal(record.token, undefined);
    assert.equal(record.device.signPublic, deviceIdentity.signPublic);
    assert.equal(record.grantId, grant.deviceId);
    assert.ok(record.sessionId);
    await api('auth/session', undefined, record.sessionId, false, 401);
    await service.stop();
    const restored = await start();
    assert.equal(restored.getStatus().hostId, invite.hostId);
    const [restoredDevice] = (await api(list, undefined, owner)).items;
    assert.equal(restoredDevice.deviceId, grant.deviceId);
    assert.equal(restoredDevice.alias, params.alias);
    client = await createSecureTransport(options);
    const session = await client.chat.request('/v1/auth/session');
    assert.equal(session.device.deviceId, grant.deviceId);
    assert.deepEqual(session.encryptedRoutes, [{ transport: 'hub', relayUrl: relay.url }]);
    await api('devices/pairing', directPair, owner, true, 503);
    const enabled = await api('direct-access/settings', {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
    });
    assert.equal(enabled.runtimeId, session.runtimeId);
    await api('devices/pairing', directPair, token, true, 403);
    const directTicket = await api('devices/pairing', directPair, owner);
    const target = parseHubPairingUri(directTicket.pairingUri);
    assert.equal(target.hostId, invite.hostId);
    assert.equal(target.hostSignPublic, invite.hostSignPublic);
    const routes = (await client.chat.request('/v1/auth/session')).encryptedRoutes;
    assert.ok(
      routes.some(
        (r) =>
          r.directUrl === target.directUrl &&
          r.tlsFingerprintSha256 === target.tlsFingerprintSha256,
      ),
    );
    const certificates = getCACertificates();
    t.after(() => setDefaultCACertificates(certificates));
    setDefaultCACertificates([
      ...certificates,
      await readFile(join(dir, 'auth', 'direct-access', 'tls-cert.pem'), 'utf8'),
    ]);
    const viaDirect = (identity) => ({
      ...target,
      deviceIdentity: identity,
      channel: directChannel(
        target.directUrl,
        target.hostId,
        identity.id,
        target.tlsFingerprintSha256,
      ),
    });
    const mobile = await createEncryptedTransport({
      ...target,
      deviceIdentity,
      directChannel,
      allowInsecureLoopbackHttp: true,
    });
    t.after(() => mobile.close());
    const bound = await mobile.request('/v1/auth/session');
    assert.equal(bound.device.deviceId, grant.deviceId);
    assert.equal(mobile.transportKind, 'direct-e2ee');
    mobile.addRoutes(bound.encryptedRoutes);
    const direct = await createSecureTransport(viaDirect(deviceIdentity));
    t.after(() => direct.close());
    assert.equal((await direct.chat.request('/v1/auth/session')).device.deviceId, grant.deviceId);
    assert.equal((await api('devices', undefined, owner)).items.length, 1);
    await assert.rejects(direct.chat.request('/v1/plugins'), { status: 404 });
    const connectedDirect = Promise.withResolvers(),
      closedDirect = Promise.withResolvers();
    direct.sync(undefined, {
      message: connectedDirect.resolve,
      error: connectedDirect.reject,
      close: closedDirect.resolve,
    });
    assert.equal((await connectedDirect.promise).accountId, session.account.accountId);
    const pairedDirect = await generateIdentity();
    await pairDevice(viaDirect(pairedDirect));
    const viaHub = await createSecureTransport({
      ...invite,
      deviceIdentity: pairedDirect,
      channel: channelFor(pairedDirect.id),
    });
    t.after(() => viaHub.close());
    const secondGrant = (await viaHub.chat.request('/v1/auth/session')).device.deviceId;
    assert.notEqual(secondGrant, grant.deviceId);
    await api('devices/' + secondGrant + '/revoke', {}, owner);
    await assert.rejects(createSecureTransport(viaDirect(pairedDirect)), /untrusted_device/);
    await assert.rejects(viaHub.chat.request('/v1/me'), /untrusted_device/);
    await api('direct-access/settings', { enabled: false });
    await closedDirect.promise;
    assert.equal((await mobile.request('/v1/auth/session')).device.deviceId, grant.deviceId);
    assert.equal(mobile.transportKind, 'hub');
    assert.equal(mobile.activeUrl, relay.url);
    assert.equal((await mobile.gateway.main()).conversationId, main.conversationId);
    assert.equal((await api('devices', undefined, owner)).items.length, 1);
    assert.equal((await client.chat.request('/v1/me')).accountId, session.account.accountId);
    assert.equal(
      (await client.chat.request('/v1/conversations/main')).conversationId,
      main.conversationId,
    );
    assert.equal((await api('devices/missing/rename', { alias: 'invalid' }, owner)).device, false);
    assert.deepEqual(
      await client.chat.request('/v1/client/device-profile', 'POST', {
        deviceId: 'missing',
        deviceName: 'Tablet'.repeat(30),
        deviceModel: 'iPad',
        alias: 'bad',
      }),
      { ok: true },
    );
    const updated = (await api(list, undefined, owner)).items[0];
    assert.equal(updated.alias, params.alias);
    assert.equal(updated.deviceModel, 'iPad');
    assert.equal(updated.deviceName.length, 64);
    for (const value of ['Tablet', 'iPad', params.alias])
      assert.ok(!frames.join('').includes(value));
    await client.chat.request('/v1/client/device-profile', 'POST', { deviceName: 'Renamed' });
    assert.equal((await api(list, undefined, owner)).items[0].deviceName, 'Renamed');
    const secondIdentity = await generateIdentity();
    const secondOptions = {
      ...readInvite(await api(issue, viaRelay, other)),
      deviceIdentity: secondIdentity,
      channel: channelFor(secondIdentity.id),
    };
    await pairDevice(secondOptions);
    const second = await createSecureTransport(secondOptions);
    t.after(() => second.close());
    const secondSession = await second.chat.request('/v1/auth/session');
    assert.notEqual(secondSession.account.accountId, session.account.accountId);
    assert.equal(
      (await api(list, undefined, other)).items[0].deviceId,
      secondSession.device.deviceId,
    );
    assert.equal((await client.chat.request('/v1/me')).accountId, session.account.accountId);
    assert.equal((await second.chat.request('/v1/me')).accountId, secondSession.account.accountId);
    await assert.rejects(
      client.chat.request('/v1/client/device-profile', 'POST', { deviceName: 42 }),
      { status: 400 },
    );
    const status = await client.chat.request('/v1/status');
    assert.equal(status.protocolVersion, 1);
    for (const path of ['/v1/direct-access/status', '/v1/debug/traces', '/v1/plugins'])
      await assert.rejects(client.chat.request(path), { status: 404 });
    await assert.rejects(client.chat.request('/v1/devices/login', 'POST', {}), { status: 404 });
    const bytes = randomBytes(512).toString('base64');
    const upload = await client.requestRaw({
      method: 'POST',
      path: '/v1/chat/attachments',
      bodyBase64: bytes,
      headers: { 'X-Attachment-Name': 'sample.bin', authorization: 'Bearer ignored' },
    });
    assert.equal(upload.status, 201, upload.bodyText);
    const { attachmentId, name } = JSON.parse(upload.bodyText);
    assert.equal(name, 'sample.bin');
    const download = await client.requestRaw({
      method: 'GET',
      path: '/v1/chat/attachments/' + attachmentId + '/content',
      responseType: 'base64',
    });
    assert.equal(download.status, 200);
    assert.equal(download.bodyBase64, bytes);
    const ready = Promise.withResolvers(),
      closed = Promise.withResolvers();
    client.sync(undefined, { message: ready.resolve, error: ready.reject, close: closed.resolve });
    assert.equal((await ready.promise).type, 'ready');
    assert.equal((await ready.promise).accountId, session.account.accountId);
    const revoke = 'devices/' + grant.deviceId + '/revoke';
    await api(revoke, {}, owner, false, 403);
    assert.equal((await api(revoke, {}, owner)).revoked, true);
    await closed.promise;
    assert.equal((await second.chat.request('/v1/me')).accountId, secondSession.account.accountId);
    await api('devices/' + secondSession.device.deviceId + '/revoke', {}, other);
    await assert.rejects(client.chat.request('/v1/status'), /untrusted_device/);
    await assert.rejects(createSecureTransport(options), /untrusted_device/);
    await service.stop();
    await writeFile(join(storage, 'bindings.json'), snapshot);
    await start();
    assert.deepEqual((await api(list, undefined, owner)).items, []);
    await assert.rejects(createSecureTransport(options), /untrusted_device/);
    for (const frame of frames)
      for (const privateValue of [token, invite.pairCode, bytes, 'sample.bin', 'Bearer '])
        assert.ok(!frame.includes(privateValue));
  },
);

// A pre-upgrade Runtime used the same key for the server and its self-signature.
async function legacyTls(root) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
  cert.setSubject([{ name: 'commonName', value: 'localhost' }]);
  cert.setIssuer(cert.subject.attributes);
  const altNames = [
    { type: 7, ip: '127.0.0.1' },
    { type: 7, ip: '::1' },
    { type: 2, value: 'localhost' },
  ];
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const certPem = forge.pki.certificateToPem(cert);
  const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'tls-cert.pem'), certPem);
  await writeFile(join(root, 'tls-key.pem'), keyPem, { mode: 0o600 });
  await writeFile(
    join(root, 'tls-meta.json'),
    JSON.stringify({ sanSignature: JSON.stringify(altNames) }),
  );
  return { source: 'imported', certPem, keyPem };
}

test(
  'Host settings persist independently and two invitations share only the signed-in account',
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-paths-'));
    const root = join(dir, 'auth', 'direct-access');
    const tls = await legacyTls(root);
    const host = randomBytes(32).toString('hex');
    const relay = await startHubRelayServer({ host: '127.0.0.1', port: 0 });
    const ca = getCACertificates();
    const clients = [];
    let service;
    t.after(async () => {
      for (const client of clients) client.close();
      setDefaultCACertificates(ca);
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
        accounts: [{ tenantId: 'local', accountId: 'local-user', token: host }],
        gateway: { host: '127.0.0.1', port: 0, hubAccess: { allowInsecureLoopbackHttp: true } },
        agent: { config: { workspaceRoot: join(dir, 'agents') } },
      },
    );
    async function start() {
      service = await startRuntimeService(config, {
        context: debugContext,
        discoverLocalIps: () => [],
        createExecution: ({ storage }) => createDebugExecution(storage, 0),
      });
    }
    await start();
    async function api(bearer, path, body, expected = 200, manage = true) {
      const res = await fetch(service.url + '/v1/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: 'Bearer ' + bearer,
          'content-type': 'application/json',
          ...(manage ? { 'x-hh-host-credential': host } : {}),
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, expected, path);
      const text = await res.text();
      assert.ok(!text.includes(relay.hostToken) && !text.includes('PRIVATE KEY'));
      return JSON.parse(text);
    }
    const register = (username) =>
      api(host, 'auth/register', { username, password: randomBytes(24).toString('hex') });
    const owner = await register('same@example.com');
    const other = await register('different@example.com');
    const settings = 'direct-access/settings';
    const get = () => api(owner.token, 'direct-access/status');
    const save = (input, ...args) => api(owner.token, settings, input, ...args);
    const hub = { relayUrl: relay.url, hostToken: relay.hostToken };
    const waitFor = async (state) => {
      for (let i = 0; i < 200; i++) {
        if (service.hubAccess.getStatus().state === state) break;
        await delay(20);
      }
      assert.equal((await get()).hub.state, state);
    };
    const builtin = join(dir, 'auth', 'remote-hosts', 'builtin');
    const advancedPath = join(builtin, 'hub-advanced.json');
    const legacySettings = async () =>
      JSON.parse(await readFile(join(builtin, 'hub.json'), 'utf8'));
    const advancedSettings = async () => JSON.parse(await readFile(advancedPath, 'utf8'));
    assert.equal((await get()).hub.relayUrl, '');
    assert.deepEqual((await get()).hub.advanced, { cloudflareStun: false });
    assert.equal((await get()).hub.forceRelay, false);
    for (const body of [{ hub }, { tls: { source: 'self_signed' } }, { serviceName: 'New' }]) {
      await api(host, settings, body, 403);
      await save(body, 403, false);
    }
    const defaultName = (await get()).hostName;
    await save({ serviceName: 'x'.repeat(65) }, 400);
    await save({ serviceName: 'bad\nname' }, 400);
    assert.equal((await save({ serviceName: ' 家里 Mac ' })).hostName, '家里 Mac');
    await save({ hub, enabled: true }, 400);
    await save({ hub: { ...hub, forceRelay: 'false' } }, 400);
    await save({ hub: { ...hub, forceRelayLocked: true } }, 400);
    await save({ hub: { ...hub, stunUrl: 'stun:example.com' } }, 400);
    for (const advanced of [
      null,
      [],
      { stun: 1 },
      { stun: { host: 'stun:other.example' } },
      { stun: { host: 'bad host' } },
      { stun: { host: 'stun.example:4444' } },
      { stun: { port: '3000' } },
      { stun: { port: 0 } },
      { stun: { port: 2.4 } },
      { stun: { port: 65536 } },
      { forceRelay: 'false' },
      { cloudflareStun: 'true' },
      { cloudflareStun: 1 },
      { cloudflareStun: null },
      { stun: { token: 'secret' } },
    ])
      await save({ hub: { ...hub, advanced } }, 400);
    await save({ hub: { ...hub, forceRelay: true, advanced: { forceRelay: false } } }, 400);
    await save({ hub: { ...hub, relayUrl: 'http://invalid.example' } }, 400);
    await save({ hub: { ...hub, hostToken: host } }, 400);
    await save({ hub: { ...hub, hostToken: owner.token } }, 400);
    await save({ hub: { ...hub, relayUrl: relay.url + '?token=private' } }, 400);
    assert.equal((await save({ hub })).hub.tokenConfigured, true);
    assert.deepEqual(await legacySettings(), { enabled: false, ...hub });
    await assert.rejects(stat(advancedPath), { code: 'ENOENT' });
    await save({ hub: { advanced: { cloudflareStun: true } } });
    assert.deepEqual(await advancedSettings(), { cloudflareStunFor: relay.url });
    for (const stun of [{ host: 'ice.example.org' }, { port: 4499 }, { host: '::1', port: 4001 }]) {
      const result = await save({ hub: { advanced: { stun } } });
      assert.deepEqual(result.hub.advanced, { stun, cloudflareStun: true });
      assert.deepEqual(await legacySettings(), { enabled: false, ...hub });
      assert.ok(!JSON.stringify(await advancedSettings()).includes(relay.hostToken));
      assert.equal((await stat(advancedPath)).mode & 0o777, 0o600);
    }
    const changed = await save({ hub: { ...hub, relayUrl: 'https://new.example' } });
    assert.deepEqual(changed.hub.advanced, { cloudflareStun: false });
    await assert.rejects(stat(advancedPath), { code: 'ENOENT' });
    await save({ hub });
    await save({ hub: { relayUrl: 'https://other.example' } }, 400);
    assert.equal((await get()).hub.relayUrl, relay.url);
    await save({ hub: { enabled: true, hostToken: randomBytes(24).toString('hex') } });
    await waitFor('reconnecting');
    await api(owner.token, 'devices/pairing', { transport: 'hub' }, 503);
    await save({ hub: { hostToken: relay.hostToken } });
    await waitFor('connected');
    const customStun = { host: 'ice.example.org', port: 4400 };
    assert.equal(
      (await save({ hub: { advanced: { stun: customStun, forceRelay: true } } })).hub.forceRelay,
      true,
    );
    assert.deepEqual(await legacySettings(), { enabled: true, ...hub });
    assert.equal((await advancedSettings()).forceRelay, true);
    await save({ hub: { enabled: true } });
    assert.deepEqual((await get()).hub.advanced, { stun: customStun, cloudflareStun: false });
    await waitFor('connected');
    const first = await save({
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      tls: { source: 'self_signed' },
    });
    assert.equal(first.listening, true);
    const spki = new X509Certificate(tls.certPem).publicKey.export({ type: 'spki', format: 'der' });
    assert.equal(first.tlsFingerprintSha256, createHash('sha256').update(spki).digest('base64url'));
    const caCert = new X509Certificate(await readFile(join(root, 'tls-root.crt')));
    assert.equal(caCert.fingerprint256, first.selfSignedRoot.fingerprintSha256);
    assert.ok(
      new X509Certificate(await readFile(join(root, 'tls-cert.pem'))).verify(caCert.publicKey),
    );
    assert.equal((await stat(join(root, 'tls-root-key.pem'))).mode & 0o777, 0o600);
    await save({ tls: { ...tls, keyPem: 'invalid PRIVATE KEY' } }, 400);
    assert.equal((await get()).listenAddress, first.listenAddress);
    const internal = first.discoveredEndpoints[0];
    const publicUrl = 'https://runtime.example';
    const mixed = await save({ customEndpoints: [publicUrl] });
    for (const endpoint of [publicUrl, mixed.discoveredEndpoints[0]]) {
      const issued = await api(owner.token, 'devices/pairing', {
        transport: 'direct-e2ee',
        endpoint,
      });
      const invite = parseHubPairingUri(issued.pairingUri);
      assert.equal(invite.directUrl, endpoint);
      assert.equal(invite.tlsFingerprintSha256, first.tlsFingerprintSha256);
    }
    assert.deepEqual((await get()).customEndpoints, [publicUrl]);
    assert.ok(internal.startsWith('https://127.0.0.1:'));
    const mistaken = 'https://second.example';
    await save({ customEndpoints: [publicUrl, mistaken] });
    await save({
      hub: { relayUrl: mistaken, enabled: false, hostToken: randomBytes(32).toString('hex') },
    });
    const directOnly = await api(owner.token, 'devices/pairing', { transport: 'direct-e2ee' });
    assert.equal(parseHubPairingUri(directOnly.pairingUri).directUrl, publicUrl);
    assert.ok(!directOnly.endpoints.includes(mistaken));
    await api(
      owner.token,
      'devices/pairing',
      { transport: 'direct-e2ee', endpoint: mistaken },
      400,
    );
    assert.deepEqual((await get()).customEndpoints, [publicUrl, mistaken]);
    await save({ hub: { ...hub, enabled: true } });
    assert.deepEqual((await get()).hub.advanced, { cloudflareStun: false });
    await save({ hub: { advanced: { stun: customStun, cloudflareStun: true } } });
    await save({ hub: { enabled: true } });
    await waitFor('connected');
    await save({ customEndpoints: [] });
    const imported = await save({ tls });
    assert.equal(imported.tlsSource, 'imported');
    assert.equal(imported.selfSignedRoot, undefined);
    const oldDownloadStatus = await new Promise((resolve, reject) => {
      const url = new URL(first.selfSignedRoot.downloadPath, imported.listenAddress);
      httpsGet(url, { ca: tls.certPem }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(oldDownloadStatus, 404);
    assert.equal(imported.tlsFingerprintSha256, first.tlsFingerprintSha256);
    const stored = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8'));
    assert.ok(!JSON.stringify(stored).includes('PRIVATE KEY'));
    const importedKey = join(root, stored.tls.certificateId + '.key');
    for (const path of [importedKey, join(dir, 'auth', 'remote-hosts', 'builtin', 'hub.json')])
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    await service.stop();
    const defaults = config.gateway.hubAccess;
    config.gateway.hubAccess = { ...defaults, enabled: false };
    await start();
    assert.equal((await get()).hub.enabled, false);
    assert.equal(service.hubAccess.getStatus().state, 'disconnected');
    await save({ hub: { enabled: true } }, 403);
    await service.stop();
    config.gateway.hubAccess = defaults;
    await start();
    await waitFor('connected');
    const restored = await get();
    // Older clients update URL, credentials and enabled state without sending a relay preference.
    assert.equal(restored.hub.forceRelay, true);
    assert.deepEqual(restored.hub.advanced, { stun: customStun, cloudflareStun: true });
    assert.deepEqual((await save({ hub: { advanced: { stun: {} } } })).hub.advanced, {
      cloudflareStun: true,
    });
    await save({ hub: { advanced: { cloudflareStun: false } } });
    assert.equal((await advancedSettings()).forceRelay, true);
    assert.equal((await save({ hub: { forceRelay: false } })).hub.forceRelay, false);
    await assert.rejects(stat(advancedPath), { code: 'ENOENT' });
    await waitFor('connected');
    assert.equal(restored.hostName, '家里 Mac');
    assert.equal(restored.tlsSource, 'imported');
    assert.equal(restored.listening, true);
    assert.equal(restored.configuredPort, 0);
    setDefaultCACertificates([...ca, tls.certPem]);
    const session = '/v1/auth/session';
    const main = '/v1/conversations/main';
    async function pair(account, transport) {
      const ticket = await api(account.token, 'devices/pairing', { transport });
      const invite = parseHubPairingUri(ticket.pairingUri, { allowInsecureLoopbackHttp: true });
      assert.equal(invite.transport, transport);
      assert.equal(invite.hostName, '家里 Mac');
      assert.ok(
        !JSON.stringify(invite).includes(relay.hostToken) &&
          !JSON.stringify(invite).includes('PRIVATE KEY'),
      );
      const deviceIdentity = await generateIdentity();
      const channel =
        transport === 'hub'
          ? createHubRelayChannel({
              ...invite,
              deviceId: deviceIdentity.id,
              allowInsecureLoopbackHttp: true,
            })
          : directChannel(
              invite.directUrl,
              invite.hostId,
              deviceIdentity.id,
              invite.tlsFingerprintSha256,
            );
      const options = { ...invite, deviceIdentity, channel };
      await pairDevice(options);
      const client = await createSecureTransport(options);
      clients.push(client);
      const view = await client.chat.request(session);
      assert.equal(view.runtimeId, restored.runtimeId);
      assert.equal(view.account.accountId, account.account.accountId);
      assert.equal(view.encryptedRoutes.length, 2);
      const conversationId = (await client.chat.request(main)).conversationId;
      assert.equal(conversationId, (await api(account.token, 'conversations/main')).conversationId);
      return { client, grant: view.device.deviceId, conversationId };
    }
    const direct = await pair(owner, 'direct-e2ee');
    const viaHub = await pair(owner, 'hub');
    assert.notEqual(direct.grant, viaHub.grant);
    assert.equal(direct.conversationId, viaHub.conversationId);
    const separate = await pair(other, 'hub');
    assert.notEqual(separate.conversationId, direct.conversationId);
    assert.deepEqual(
      (await api(other.token, 'devices')).items.map((d) => d.deviceId),
      [separate.grant],
    );
    assert.equal((await api(owner.token, 'devices')).items.length, 2);
    const renamed = await save({ serviceName: '办公室 Mac' });
    assert.equal(renamed.listenAddress, restored.listenAddress);
    assert.equal(renamed.hub.hostId, restored.hub.hostId);
    assert.equal((await viaHub.client.chat.request(session)).device.deviceId, viaHub.grant);
    assert.equal((await save({ serviceName: '' })).hostName, defaultName);
    for (const transport of ['hub', 'direct-e2ee']) {
      const { pairingUri } = await api(owner.token, 'devices/pairing', { transport });
      assert.equal(
        parseHubPairingUri(pairingUri, { allowInsecureLoopbackHttp: true }).hostName,
        defaultName,
      );
    }
    await api(owner.token, 'devices/' + viaHub.grant + '/revoke', {});
    await assert.rejects(viaHub.client.chat.request(session), /untrusted_device/);
    assert.equal(
      (await separate.client.chat.request(session)).account.accountId,
      other.account.accountId,
    );
    assert.equal((await save({ hub: { enabled: false } })).hub.state, 'disconnected');
    assert.equal((await direct.client.chat.request(session)).device.deviceId, direct.grant);
    await save({ tls: { source: 'self_signed' } });
    assert.deepEqual((await get()).selfSignedRoot, first.selfSignedRoot);
    await assert.rejects(stat(importedKey), { code: 'ENOENT' });
    await service.stop();
    // A previous trial stored forceRelay in hub.json. Migrate only on an explicit save.
    const baseline = await legacySettings();
    await writeFile(join(builtin, 'hub.json'), JSON.stringify({ ...baseline, forceRelay: true }));
    await start();
    assert.equal((await get()).hub.forceRelay, true);
    await assert.rejects(stat(advancedPath), { code: 'ENOENT' });
    await save({ hub: { enabled: false } });
    assert.deepEqual(await legacySettings(), baseline);
    assert.deepEqual(await advancedSettings(), { forceRelay: true });
    await service.stop();
    const extensions = { futureMode: 'test', futureOptions: { enabled: true } };
    await writeFile(advancedPath, JSON.stringify({ ...extensions, forceRelay: true }));
    await start();
    assert.equal((await get()).hub.forceRelay, true);
    assert.deepEqual((await get()).hub.advanced, { cloudflareStun: false });
    await save({ hub: { advanced: { forceRelay: false } } });
    assert.deepEqual(await advancedSettings(), extensions);
    await service.stop();
    config.gateway.hubAccess = { ...defaults, stunUrl: 'stun:legacy.example.org' };
    await start();
    assert.equal((await get()).hub.advanced, undefined);
    await save({ hub: { advanced: { cloudflareStun: true } } }, 403);
    await service.stop();
    config.gateway.hubAccess = { ...defaults, forceRelay: true };
    await start();
    const locked = (await get()).hub;
    assert.equal(locked.forceRelay, true);
    assert.equal(locked.forceRelayLocked, true);
    await save({ hub: { forceRelay: false } }, 403);
    await save({ hub: { advanced: { forceRelay: false } } }, 403);
    await save({ hub: { enabled: false, forceRelay: true } });
    await service.stop();
    config.gateway.hubAccess = defaults;
    await start();
    assert.equal((await get()).hub.forceRelay, false);
    assert.equal((await get()).hub.enabled, false);
    assert.equal((await get()).listening, true);
    assert.deepEqual((await get()).selfSignedRoot, first.selfSignedRoot);
  },
);
