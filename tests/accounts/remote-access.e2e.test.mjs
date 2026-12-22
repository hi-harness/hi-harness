import '../../scripts/dev/distribution.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { directChannel } from '../support/direct-channel.mjs';
import { desktopAccounts } from '../../apps/desktop/dev/accounts.mjs';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { startHubRelayServer } from '../../apps/hub/dist/index.js';
import { createChatClient, createDeviceClient } from '../../packages/client-sdk/dist/index.js';
import {
  pairEncryptedMobileDevice,
  createMobileEncryptedTransport,
} from '../../apps/mobile/dist/transport/encrypted-core.js';
import {
  createSecureTransport,
  createHubRelayChannel,
  parseHubPairingUri,
} from '../../packages/secure-transport/dist/index.js';

const secret = () => randomBytes(32).toString('hex');

async function fixture(t, direct, legacy = undefined) {
  const dir = await mkdtemp(join(tmpdir(), 'hh-connectors-'));
  const ca = getCACertificates();
  let service,
    relay,
    proxy,
    base,
    cookie = '',
    revision;
  t.after(async () => {
    proxy?.close();
    await service?.stop();
    await relay?.close();
    setDefaultCACertificates(ca);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const id = direct ? 'direct-lan-connector' : 'hub-connector';
  const extension = join(dir, 'obsolete.mjs');
  if (legacy) {
    const manifest = {
      id,
      name: 'Retired transport',
      description: 'Removed',
      kind: 'extension',
      version: legacy,
      contractVersion: 1,
      implementation: 'implemented',
      capabilities: ['http:register'],
    };
    await writeFile(
      extension,
      'export const obsolete={manifest:' +
        JSON.stringify(manifest) +
        ',create(){throw Error("Must never activate")}}',
    );
  }
  const catalog = join(dir, 'catalog.json'),
    plugins = [];
  for (const [module, key] of [
    [resolve('plugins/agent-definitions/local/dist/index.js'), 'localAgentDefinePlugin'],
    [resolve('plugins/storage/sqlite/dist/index.js'), 'sqliteStoragePlugin'],
    ...(legacy ? [[extension, 'obsolete']] : []),
  ]) {
    const { manifest } = (await import(module))[key];
    plugins.push({ module, export: key, manifest, grants: manifest.capabilities ?? [] });
  }

  await writeFile(catalog, JSON.stringify({ version: 1, plugins }));
  const host = secret();
  if (!direct) relay = await startHubRelayServer({ host: '127.0.0.1', port: 0 });
  // Register the same chat routes Mobile uses. Debug execution only serves the core conversation API.
  const runtimeConfigPath = join(dir, 'profiles.json');
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({
      profiles: [
        {
          profileId: 'claude-code',
          kind: 'claude-code',
          cwd: dir,
          command: process.execPath,
          commandArgs: [
            resolve('packages/harness-driver-claude-code/tests/fixtures/mock-claude.mjs'),
          ],
        },
      ],
    }),
  );
  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      gateway: {
        host: '127.0.0.1',
        port: 0,
        syncIntervalMs: 80,
        ...(!direct
          ? {
              hubAccess: {
                relayUrl: relay.url,
                relayToken: relay.hostToken,
                allowInsecureLoopbackHttp: true,
              },
            }
          : {}),
      },
      storage: { dataRoot: dir },
      accounts: [
        { tenantId: 'local', accountId: 'local-user', token: host, manageHarnesses: true },
      ],
      agent: { config: { workspaceRoot: join(dir, 'agents') } },
      pluginCatalog: catalog,
      runtimeConfigPath,
      ...(legacy ? { pluginDefaults: { [id]: { enabled: true } } } : {}),
    },
  );
  async function start() {
    proxy?.close();
    await service?.stop();
    service = await startRuntimeService(config, {
      discoverLocalIps: () => [],
    });
    const desktop = desktopAccounts({ url: service.url, token: host }, dir, {
      ownsManagementTarget: true,
      persistentGateway: true,
    });
    const handle = desktop.handler(
      () => base,
      () => {},
      true,
    );
    proxy = createServer((req, res) => void handle(req, res, () => res.writeHead(404).end()));
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    base = 'http://127.0.0.1:' + proxy.address().port;
    return session();
  }
  async function request(path, body, status = 200) {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        ...(revision ? { 'x-hh-identity': revision } : {}),
      },
      body: JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, status, path + ' ' + (result.code ?? result.error?.code ?? ''));
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return result;
  }
  async function session() {
    const result = await request('/hh-account/session?verifyProvider=0');
    revision = result.revision;
    return result.session;
  }
  const api = (path, ...args) => request('/hh-api/v1/' + path, ...args);
  const invite = () => api('devices/pairing', { transport: direct ? 'direct-e2ee' : 'hub' });
  async function connect() {
    if (direct) {
      await api('direct-access/settings', { enabled: true, host: '127.0.0.1', port: 0 });
      setDefaultCACertificates([
        ...ca,
        await readFile(join(dir, 'auth', 'direct-access', 'tls-cert.pem'), 'utf8'),
      ]);
    } else {
      for (let i = 0; i < 200 && !service.hubAccess.getStatus().connected; i++) await delay(10);
      assert.equal(service.hubAccess.getStatus().connected, true);
    }
  }
  async function register(name, transferGuest) {
    await request('/hh-account/register', {
      username: name + '@example.com',
      password: secret(),
      ...(transferGuest ? { transferGuest } : {}),
    });
    return (await session()).account;
  }
  async function missingCredential() {
    const bearer = JSON.parse(Buffer.from(cookie.split('=')[1], 'base64url')).token;
    for (const path of [
      'devices/pairing',
      'devices/pairing/clear',
      'devices/device/revoke',
      'devices/device/rename',
    ]) {
      const res = await fetch(service.url + '/v1/' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
        body: JSON.stringify({ hostCredential: host, transport: direct ? 'direct-e2ee' : 'hub' }),
      });
      assert.equal(res.status, 403);
    }
  }
  async function getMain() {
    const bearer = cookie ? JSON.parse(Buffer.from(cookie.split('=')[1], 'base64url')).token : host;
    const res = await fetch(service.url + '/v1/conversations/main', {
      headers: { authorization: 'Bearer ' + bearer },
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  function saveIdentity() {
    const saved = cookie;
    return async () => {
      cookie = saved;
      return start();
    };
  }
  const guest = await start();
  return {
    guest,
    getMain,
    saveIdentity,
    api,
    invite,
    register,
    connect,
    start,
    missingCredential,
    id,
  };
}

for (const direct of [false, true]) {
  const label = direct ? 'Runtime Direct' : 'Runtime Hub';
  for (const version of ['0.1.0', '0.2.0', '0.3.0-dev.0'])
    test(
      label + ' rejects a simulated ' + version + ' manifest before activation',
      { timeout: 30000 },
      async (t) => {
        const { api, id } = await fixture(t, direct, version);
        const entry = (await api('plugins')).items.find((item) => item.manifest.id === id);
        assert.equal(entry.error, 'plugin_upgrade_required');
        assert.deepEqual(entry.routes, []);
        const denial = await api('plugins/' + id + '/enable', {}, 403);
        assert.equal(denial.error, 'plugin_upgrade_required');
      },
    );
  for (const upgrade of [false, true])
    test(
      label + ' through desktop proxy, ' + (upgrade ? 'retained guest data' : 'independent email'),
      { timeout: 45000 },
      async (t) => {
        const {
          guest,
          getMain,
          saveIdentity,
          api,
          invite: ticket,
          register,
          connect,
          start,
          missingCredential,
        } = await fixture(t, direct);
        const initial = await getMain();
        await connect();
        await api('devices/pairing', { transport: direct ? 'direct-e2ee' : 'hub' }, 403);
        assert.deepEqual((await api('devices')).items, []);
        const owner = await register('owner', upgrade ? guest.account.accountId : undefined);
        assert.equal(owner.accountId === guest.account.accountId, upgrade);
        const main = await getMain();
        if (upgrade) assert.equal(initial.conversationId, main.conversationId);
        await connect();
        await missingCredential();
        const cleared = await ticket();
        assert.equal((await api('devices/pairing/clear', {})).ok, true);
        const policy = direct ? { directChannel } : { allowInsecureLoopbackHttp: true };
        await assert.rejects(
          pairEncryptedMobileDevice(cleared.pairingUri, policy),
          /invalid_or_expired_pair_code/,
        );
        const { pairingUri } = await ticket();
        const invite = parseHubPairingUri(pairingUri, policy);
        assert.ok(pairingUri.startsWith('hhpair://v1?d='));
        assert.equal(invite.transport, direct ? 'direct-e2ee' : 'hub');
        assert.equal(Boolean(invite.directUrl), direct);
        assert.equal(Boolean(invite.relayUrl), !direct);
        if (direct) {
          await assert.rejects(pairEncryptedMobileDevice(pairingUri), /pinning unavailable/);
          const wrongPin = {
            ...invite,
            tlsFingerprintSha256: randomBytes(32).toString('base64url'),
          };
          await assert.rejects(
            pairEncryptedMobileDevice(
              'hhpair://v1?d=' + Buffer.from(JSON.stringify(wrongPin)).toString('base64url'),
              policy,
            ),
            /SPKI mismatch/,
          );
        }
        const mobile = await pairEncryptedMobileDevice(pairingUri, {
          ...policy,
          deviceName: upgrade ? 'Android Device' : 'phone',
          ...(!upgrade ? { platform: 'ios' } : {}),
        });
        const phone = await createMobileEncryptedTransport({ ...mobile, ...policy }, {});
        t.after(() => phone.close());
        const [session, me, agents] = await Promise.all([
          createDeviceClient(phone).session(),
          phone.gateway.me(),
          phone.gateway.agents(),
        ]);
        const [grant] = (await api('devices')).items;
        assert.equal(session.account.accountId, owner.accountId);
        assert.equal(session.device.deviceId, grant.deviceId);
        assert.equal(grant.platform, upgrade ? 'android' : 'ios');
        assert.equal(me.accountId, owner.accountId);
        assert.ok(agents.items.length);
        assert.equal((await phone.gateway.main()).conversationId, main.conversationId);
        const chat = createChatClient(phone, { includeEvents: true });
        const info = await chat.mainConversation();
        assert.equal(info.conversationId, main.conversationId);
        assert.equal(
          (await chat.get(info.conversationId, 40, { paged: true })).conversationId,
          main.conversationId,
        );
        await assert.rejects(phone.request('/v1/memory-store/status'), { status: 404 });
        assert.equal((await phone.gateway.status()).capabilities.messageQuotes, true);
        await assert.rejects(
          chat.send(info.conversationId, 'Explain', 'missing-source', undefined, undefined, [
            { mode: 'message', messageId: 'missing' },
          ]),
          { status: 400, message: 'gateway_http_400' },
        );
        const deviceId = mobile.deviceId;
        const open = async (address) => {
          const channel = direct
            ? directChannel(address, invite.hostId, deviceId, invite.tlsFingerprintSha256)
            : createHubRelayChannel({
                ...invite,
                ...policy,
                relayUrl: address,
                deviceId,
              });
          const sec = await createSecureTransport({
            ...invite,
            channel,
            deviceIdentity: mobile.deviceIdentity,
            syncMode: 'invalidate',
          });
          t.after(() => sec.close());
          return sec;
        };
        const first = await open(invite.directUrl ?? invite.relayUrl);
        const duplicate = await ticket();
        await assert.rejects(
          pairEncryptedMobileDevice(duplicate.pairingUri, {
            ...policy,
            deviceIdentity: mobile.deviceIdentity,
          }),
        );
        assert.equal((await api('devices')).items.length, 1);
        await first.chat.request('/v1/client/device-profile', 'POST', { deviceName: 'Updated' });
        const renamed = await api('devices/' + grant.deviceId + '/rename', { alias: 'Desk' });
        assert.equal(renamed.device.deviceName, 'Updated');
        const restart = saveIdentity();
        const other = await register('other');
        assert.notEqual(other.accountId, owner.accountId);
        assert.deepEqual((await api('devices')).items, []);
        assert.equal(
          (await api('devices/' + grant.deviceId + '/rename', { alias: 'unauthorized' })).device,
          false,
        );
        assert.equal((await first.chat.request('/v1/me')).accountId, owner.accountId);
        assert.equal((await api('devices/' + grant.deviceId + '/revoke', {})).revoked, false);
        assert.equal((await restart()).account.accountId, owner.accountId);
        await connect();
        const restored = parseHubPairingUri((await ticket()).pairingUri, policy);
        assert.equal(restored.hostId, invite.hostId);
        assert.equal(restored.hostSignPublic, invite.hostSignPublic);
        assert.equal((await api('devices')).items[0].alias, 'Desk');
        const address = restored.directUrl ?? restored.relayUrl;
        const sec = await open(address);
        assert.equal((await sec.chat.request('/v1/auth/session')).device.deviceId, grant.deviceId);
        const ready = Promise.withResolvers(),
          closed = Promise.withResolvers();
        sec.sync(undefined, { message: ready.resolve, error: ready.reject, close: closed.resolve });
        assert.equal((await ready.promise).accountId, owner.accountId);
        await missingCredential();
        assert.equal((await api('devices/' + grant.deviceId + '/revoke', {})).revoked, true);
        await closed.promise;
        assert.deepEqual((await api('devices')).items, []);
        await assert.rejects(
          sec.chat.request('/v1/client/device-profile', 'POST', { deviceName: 'revoked' }),
        );
        await assert.rejects(sec.chat.request('/v1/me'), /untrusted_device/);
        await assert.rejects(open(address), /untrusted_device/);
        const issue = async () => (await ticket()).pairingUri;
        const scan = (uri) =>
          pairEncryptedMobileDevice(uri, {
            ...policy,
            deviceIdentity: mobile.deviceIdentity,
            deviceName: 'iPhone',
          });
        await scan(await issue());
        const revokedSession = sec.sessionId;
        await assert.rejects(
          sec.chat.request('/v1/client/device-profile', 'POST', { deviceName: 'stale' }),
          /session_unknown/,
        );
        assert.equal(sec.sessionId, revokedSession);
        const stale = await open(address);
        const prior = await stale.chat.request('/v1/auth/session');
        assert.notEqual(prior.device.deviceId, grant.deviceId);
        assert.equal(prior.device.platform, 'ios');
        await stale.chat.request('/v1/auth/logout', 'POST', {});
        await assert.rejects(stale.chat.request('/v1/me'));
        const replacement = await issue();
        const race = await Promise.allSettled([scan(replacement), scan(replacement)]);
        assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
        await assert.rejects(
          stale.chat.request('/v1/client/device-profile', 'POST', { deviceName: 'stale' }),
          /session_unknown/,
        );
        const renewed = await open(address);
        const latest = await renewed.chat.request('/v1/auth/session');
        assert.notEqual(latest.device.deviceId, prior.device.deviceId);
        assert.deepEqual(
          (await api('devices')).items.map((item) => item.deviceId),
          [latest.device.deviceId],
        );
        await assert.rejects(
          renewed.chat.request('/v1/devices/pairing', 'POST', { transport: 'hub' }),
          { status: 404 },
        );
      },
    );
}
