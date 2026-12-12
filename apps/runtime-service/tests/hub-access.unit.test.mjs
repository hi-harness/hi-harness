import '../../../scripts/dev/distribution.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, stat, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { createDecipheriv, randomBytes } from 'node:crypto';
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
