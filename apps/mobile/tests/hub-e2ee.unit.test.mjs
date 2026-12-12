import { createTestHost } from '../../../tests/support/transport-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { ensureHubCryptoProvider, detectQrFromImageUri } from '../dist/transport/hub-crypto.js';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { createRequire, registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { startHubRelayServer } from '../../../apps/hub/dist/index.js';
import { connectHostToHub } from '../../../packages/secure-transport/dist/index.js';
import {
  formatHubPairingUri,
  generateIdentity,
  setCryptoProvider,
} from '@hi-harness/secure-transport/client';
import {
  createMobileEncryptedTransport,
  pairEncryptedMobileDevice,
} from '../dist/transport/encrypted-core.js';

function localTls(t) {
  const forge = createRequire(new URL('../../runtime-service/package.json', import.meta.url))(
    'node-forge',
  );
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const leaf = forge.pki.createCertificate();
  leaf.publicKey = forge.pki.publicKeyFromPem(publicKey);
  leaf.serialNumber = '01';
  leaf.validity.notBefore = new Date(Date.now() - 60000);
  leaf.validity.notAfter = new Date(Date.now() + 3600000);
  leaf.setSubject([{ name: 'commonName', value: 'localhost' }]);
  leaf.setIssuer(leaf.subject.attributes);
  leaf.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }]);
  leaf.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  const cert = forge.pki.certificateToPem(leaf);
  const previous = getCACertificates();
  setDefaultCACertificates([cert]);
  t.after(() => setDefaultCACertificates(previous));
  return { cert, key: privateKey };
}

test(
  'Hub adapter pairs over HTTPS and scopes RPC, WSS invalidations and binary files to one agent',
  { timeout: 15000 },
  async (t) => {
    const frames = [];
    const relay = await startHubRelayServer({
      host: '127.0.0.1',
      port: 0,
      tls: localTls(t),
      onWireFrame: (_, text) => frames.push(text),
    });
    let uploaded;
    const host = await createTestHost({
      async dispatchRpc(input) {
        const headers = new Headers(input.headers);
        assert.equal(headers.has('authorization'), false);
        assert.equal(headers.get('x-agent-id'), 'second');
        if (input.path === '/v1/agents')
          return {
            status: 200,
            headers: {},
            bodyText: JSON.stringify({ items: [{ agentId: 'second' }] }),
          };
        if (input.path === '/v1/chat/attachments') {
          uploaded = input.bodyBase64;
          return { status: 201, headers: {}, bodyText: '{"attachmentId":"abc"}' };
        }
        if (input.path === '/v1/chat/attachments/abc/content')
          return {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
            bodyBase64: uploaded,
          };
        return input.body;
      },
      openUpstreamSync({ cursor, agentId, mode, onEvent }) {
        onEvent({ type: 'ready', protocolVersion: 1, agentId, accountId: 'mobile' });
        if (mode === 'invalidate') onEvent({ type: 'invalidate', cursor });
        return { close() {} };
      },
    });
    const ready = Promise.withResolvers();
    const agent = connectHostToHub({
      secureHost: host,
      relayUrl: relay.url,
      relayAuthToken: relay.hostToken,
      onState: (s) => {
        if (s === 'connected') ready.resolve();
      },
      onError: (err) => {
        if (err) ready.reject(err);
      },
    });
    let transport;
    t.after(async () => {
      transport?.close();
      agent.close();
      host.closeAll();
      await relay.close();
    });
    await ready.promise;
    const invite = host.createPairInvite({ relayUrl: relay.url.replace('https:', 'wss:') });
    const paired = await pairEncryptedMobileDevice(formatHubPairingUri(invite), {
      deviceName: 'Private phone',
    });
    assert.equal(host.registered(paired.deviceIdentity.id).deviceId, paired.deviceIdentity.id);
    const webInvite = host.createPairInvite({ relayUrl: relay.url });
    const webUri = formatHubPairingUri(webInvite).replace(
      'hhpair://v1?',
      'https://app.example/#/pair?',
    );
    const webPair = await pairEncryptedMobileDevice(webUri, {
      deviceIdentity: paired.deviceIdentity,
    });
    assert.equal(webPair.deviceId, paired.deviceId);
    const content = randomBytes(4096).toString('base64');
    const files = new Map([['file://source', content]]);
    transport = await createMobileEncryptedTransport(
      { ...paired, agentId: 'second' },
      {
        async readBase64(uri) {
          return files.get(uri);
        },
        async writeBase64(uri, value) {
          files.set(uri, value);
        },
      },
    );
    assert.equal(transport.transportKind, 'hub');
    const body = { text: 'secret mobile message' };
    assert.deepEqual(await transport.request('/v1/chat/conversations', 'POST', body), body);
    assert.deepEqual(await transport.gateway.agents(), { items: [{ agentId: 'second' }] });
    const synced = Promise.withResolvers();
    const revoked = Promise.withResolvers();
    const events = [];
    const connection = transport.connect({
      cursor: 'private-cursor',
      onState() {},
      onEvent(event) {
        events.push(event);
        if (event.type === 'invalidate') synced.resolve();
      },
      onError(error) {
        if (error.message.includes('device_revoked')) revoked.resolve();
        else synced.reject(error);
      },
    });
    await synced.promise;
    assert.equal(events[0].agentId, 'second');
    assert.equal(events[1].cursor, 'private-cursor');
    const upload = await transport.uploadFile('/v1/chat/attachments', 'file://source');
    assert.equal(upload.status, 201);
    assert.equal(JSON.parse(upload.bodyText).attachmentId, 'abc');
    const path = '/v1/chat/attachments/abc/content';
    assert.equal((await transport.fetchBinaryBase64(path)).bodyBase64, content);
    assert.equal((await transport.downloadFile(path, 'file://copy')).savedFileUri, 'file://copy');
    assert.equal(files.get('file://copy'), content);
    await assert.rejects(transport.fetch('https://elsewhere.example/v1/agents'));
    await assert.rejects(
      transport.downloadFile(path, 'file://ignored', { signal: AbortSignal.abort() }),
    );
    assert.ok(!files.has('file://ignored'));
    for (const frame of frames)
      for (const secret of [
        invite.pairCode,
        webInvite.pairCode,
        'Private phone',
        body.text,
        'private-cursor',
        content,
        'Bearer ',
        '/v1/agents',
      ])
        assert.ok(!frame.includes(secret));
    await host.revokeDevice(paired.deviceId);
    await revoked.promise;
    connection.close();
    await assert.rejects(transport.gateway.agents(), { code: 'device_revoked' });
    transport.close();
    await assert.rejects(transport.request('/v1/me'), /transport_closed/);
  },
);

test('Direct QR pairing and reconnect use the same endpoint, host identity and pin', async (t) => {
  const host = await createTestHost({
    async dispatchRpc({ path }) {
      return { path };
    },
    openUpstreamSync: assert.fail,
  });
  t.after(() => host.closeAll());
  const directUrl = 'https://direct.example:8443';
  const pin = 'A'.repeat(43);
  const invite = host.createPairInvite({ directUrl, tlsFingerprintSha256: pin });
  const uri = formatHubPairingUri(invite);
  await assert.rejects(pairEncryptedMobileDevice(uri), /pinning unavailable/);
  const endpoints = [];
  const directChannel = (...args) => {
    endpoints.push(args);
    return {
      kind: 'direct',
      exchange: async (frame) => (await host.handleRpcEnvelope(frame)).body,
      openStream: assert.fail,
    };
  };
  const paired = await pairEncryptedMobileDevice(uri, { directChannel });
  assert.equal(paired.directUrl, directUrl);
  assert.equal(paired.relayUrl, undefined);
  assert.equal(paired.tlsFingerprintSha256, pin);
  assert.equal(paired.pairCode, undefined);
  await assert.rejects(
    createMobileEncryptedTransport(
      { ...paired, relayUrl: 'https://relay.example', directChannel },
      {},
    ),
    /invalid_direct_origin/,
  );
  const transport = await createMobileEncryptedTransport({ ...paired, directChannel }, {});
  t.after(() => transport.close());
  assert.equal(transport.transportKind, 'direct-e2ee');
  assert.deepEqual(await transport.request('/v1/me'), { path: '/v1/me' });
  const expected = [directUrl, host.hostId, paired.deviceId, pin];
  assert.deepEqual(endpoints, [expected, expected]);
});

test('WebCrypto is required only when used and can be injected', async () => {
  ensureHubCryptoProvider();
  assert.equal(await detectQrFromImageUri('file://test'), null);
  assert.ok((await generateIdentity()).id);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const crypto = globalThis.crypto;
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
    const module = await import('../../../packages/secure-transport/dist/crypto.js?without-global');
    await assert.rejects(module.generateIdentity(), /setCryptoProvider/);
    setCryptoProvider(crypto);
    assert.ok((await generateIdentity()).id);
  } finally {
    setCryptoProvider(undefined);
    Object.defineProperty(globalThis, 'crypto', original);
  }
});

test('SQLite migration preserves existing Direct pins and keeps Hub secrets profile-scoped', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE connection_profiles(
 profile_id TEXT PRIMARY KEY,runtime_id TEXT,host_name TEXT,endpoint TEXT,trust_mode TEXT NOT NULL,tls_fingerprint_sha256 TEXT,account_id TEXT,account_name TEXT,account_email TEXT,device_id TEXT,device_name TEXT,active_agent_id TEXT,is_active INTEGER,last_connected_at TEXT);
 INSERT INTO connection_profiles VALUES('direct','old','Laptop','https://direct.example','pin','existing-pin','u','User','user@example.com','device','phone','a',1,'2026-01-01');`);
  // Use real SQLite with the synchronous Expo calling convention, and a separate Keychain stand-in.
  globalThis.mobileTestDb = {
    execSync: (sql) => db.exec(sql),
    getAllSync: (sql) => db.prepare(sql).all(),
    getFirstSync: (sql) => db.prepare(sql).get(),
    runSync: (sql, args = []) => db.prepare(sql).run(...args),
    withTransactionSync(fn) {
      db.exec('BEGIN');
      try {
        fn();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const source =
        specifier === 'expo-sqlite'
          ? 'export const openDatabaseSync=()=>globalThis.mobileTestDb'
          : specifier === 'expo-secure-store'
            ? 'const items=new Map();export const setItemAsync=(key,value)=>items.set(key,value),getItemAsync=key=>items.get(key),deleteItemAsync=key=>items.delete(key)'
            : '';
      return source
        ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) }
        : next(specifier, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.mobileTestDb;
  });
  const profiles = await import('../dist/storage/profiles.js');
  const creds = await import('../dist/storage/credentials.js');
  const legacy = profiles.getActiveSavedProfile();
  assert.equal(legacy.transportKind, 'direct');
  assert.equal(legacy.tlsFingerprintSha256, 'existing-pin');
  const { trustMode, tlsFingerprintSha256, ...common } = legacy;
  const identity = await generateIdentity();
  const hub = {
    ...common,
    profileId: 'hub.abc',
    runtimeId: 'abc',
    transportKind: 'hub',
    hostId: 'abc',
    hostSignPublic: 'sign',
    hostDhPublic: 'dh',
    deviceId: identity.id,
  };
  profiles.upsertSavedProfile(hub);
  profiles.upsertSavedProfile({ ...common, profileId: 'ca', trustMode: 'ca', isActive: false });
  assert.deepEqual(profiles.getActiveSavedProfile(), hub);
  assert.equal(profiles.listSavedProfiles().length, 3);
  const selfHosted = {
    ...hub,
    profileId: 'direct-e2ee.abc',
    transportKind: 'direct-e2ee',
    tlsFingerprintSha256: 'A'.repeat(43),
  };
  profiles.upsertSavedProfile(selfHosted);
  assert.deepEqual(profiles.getActiveSavedProfile(), selfHosted);
  const accountSession = {
    runtimeId: 'real-runtime',
    account: { accountId: 'alice' },
    device: { deviceId: 'grant' },
    encryptedRoutes: [
      { transport: 'hub', relayUrl: 'https://relay.example' },
      {
        transport: 'direct-e2ee',
        directUrl: 'https://host.example',
        tlsFingerprintSha256: 'A'.repeat(43),
      },
    ],
  };
  const fresh = { ...hub, profileId: '', accountId: '', runtimeId: '' };
  const bound = profiles.bindEncryptedProfile(fresh, accountSession);
  const filtered = profiles.bindEncryptedProfile(fresh, {
    ...accountSession,
    encryptedRoutes: [
      { transport: 'hub', relayUrl: 'http://127.0.0.1:8765' },
      {
        transport: 'direct-e2ee',
        directUrl: 'https://host.example',
        tlsFingerprintSha256: 'invalid',
      },
      { ...accountSession.encryptedRoutes[0], token: 'ignored' },
    ],
  });
  assert.deepEqual(filtered.encryptedRoutes, [accountSession.encryptedRoutes[0]]);
  assert.equal(bound.keyId, identity.id);
  assert.equal(bound.deviceId, 'grant');
  assert.equal(bound.profileId, 'real-runtime::alice');
  profiles.upsertSavedProfile(bound);
  assert.deepEqual(profiles.getActiveSavedProfile(), bound);
  const fromDirect = profiles.bindEncryptedProfile(
    { ...fresh, transportKind: 'direct-e2ee', endpoint: 'https://host.example' },
    accountSession,
  );
  profiles.upsertSavedProfile(fromDirect);
  assert.equal(
    profiles.listSavedProfiles().filter((p) => p.profileId === bound.profileId).length,
    1,
  );
  const otherSession = { ...accountSession, account: { accountId: 'bob' } };
  assert.notEqual(profiles.bindEncryptedProfile(fresh, otherSession).profileId, bound.profileId);
  assert.throws(() => profiles.bindEncryptedProfile(bound, otherSession), /identity changed/);
  assert.throws(
    () => profiles.bindEncryptedProfile(bound, { ...accountSession, runtimeId: 'other' }),
    /identity changed/,
  );
  assert.throws(
    () => profiles.bindEncryptedProfile({ ...fresh, hostDhPublic: 'forged' }, accountSession),
    /key changed/,
  );
  await creds.saveDeviceToken('direct', 'device-token');
  await creds.saveHubDeviceIdentity(hub.profileId, identity);
  assert.deepEqual(await creds.loadHubDeviceIdentity(hub.profileId), identity);
  assert.ok(
    !JSON.stringify(db.prepare('SELECT * FROM connection_profiles').all()).includes(
      identity.signPrivateJwk.d,
    ),
  );
  await creds.deleteHubDeviceIdentity(hub.profileId);
  assert.equal(await creds.loadHubDeviceIdentity(hub.profileId), null);
  assert.equal(await creds.loadDeviceToken('direct'), 'device-token');
  profiles.setActiveSavedProfile('direct');
  assert.deepEqual(profiles.getActiveSavedProfile(), legacy);
});
