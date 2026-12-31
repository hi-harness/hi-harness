import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateIdentity,
  parseHubPairingUri,
  ReplayWindow,
} from '@hi-harness/secure-transport/client';
import { randomBytes } from 'node:crypto';
import { openConnection } from '../dist/browser.js';
import { syncProfile } from '../dist/device-info.js';
import { runtime } from '../dist/runtime.js';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chatInlineImagePath } from '@hi-harness/client-sdk';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import '../../../scripts/dev/distribution.mjs';
import { startHubRelayServer } from '../../hub/dist/index.js';
import { readConfig, startRuntimeService } from '../../runtime-service/dist/index.js';

const encode = (invite) => Buffer.from(JSON.stringify(invite)).toString('base64url');
test('native and hash invites, invalid origins, expiry and unexpected fields', async (t) => {
  const key = await generateIdentity();
  const invite = {
    v: 1,
    hostId: key.id,
    hostSignPublic: key.signPublic,
    hostDhPublic: key.dhPublic,
    hostName: 'Host',
    transport: 'hub',
    relayUrl: 'https://relay.example',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    pairCode: randomBytes(24).toString('base64url'),
  };
  for (const prefix of ['hhpair://v1?d=', 'https://example.org/sub/#/pair?d=', '#/pair?d=']) {
    assert.deepEqual(parseHubPairingUri(prefix + encode(invite)), invite);
  }
  for (const prefix of [
    'hhhub://v1?d=',
    'hhdirect://v1?d=',
    'http://app.example/#/pair?d=',
    'https://user@app.example/#/pair?d=',
    'https://example.org/sub/?d=conflict#/pair?d=',
    '#d=',
    '#pair=',
  ])
    assert.throws(() => parseHubPairingUri(prefix + encode(invite)));
  for (const extra of [
    { transport: undefined },
    { transport: 'direct-e2ee' },
    { expiresAt: undefined },
    { rid: 'runtime' },
    { directUrl: 'https://host.example' },
    { relayUrl: 'http://unsafe.example' },
    { expiresAt: new Date(0).toISOString() },
    { token: 'oops' },
    { pairCode: '' },
  ]) {
    assert.throws(() => parseHubPairingUri('#/pair?d=' + encode({ ...invite, ...extra })));
  }
  await assert.rejects(
    openConnection('#/pair?d=' + encode({ ...invite, hostId: '0'.repeat(24) }), []),
    /host_id_mismatch/,
  );
});
test('replay window allows bounded reordering only', () => {
  const w = new ReplayWindow();
  assert.deepEqual(
    [70, 7, 6, 7, 70, 0, 71].map((n) => w.accept(n)),
    [true, true, false, false, false, false, true],
  );
});

test(
  'Web uses Runtime grants, isolated accounts and the shared SDK through the workspace Relay',
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-web-'));
    const token = randomBytes(32).toString('hex');
    const wire = [];
    const relay = await startHubRelayServer({
      host: '127.0.0.1',
      port: 0,
      onWireFrame: (_, text) => wire.push(text),
    });
    let service;
    const connections = [];
    t.after(async () => {
      for (const c of connections) c.close();
      await service?.stop();
      await relay.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    // Exercise production chat routes with a deterministic local executor.
    const runtimeConfigPath = join(dir, 'profiles.json');
    await writeFile(
      runtimeConfigPath,
      JSON.stringify({
        profiles: [
          {
            kind: 'claude-code',
            profileId: 'claude-code',
            cwd: dir,
            command: process.execPath,
            commandArgs: [
              fileURLToPath(
                new URL(
                  '../../../packages/harness-driver-claude-code/tests/fixtures/mock-claude.mjs',
                  import.meta.url,
                ),
              ),
            ],
          },
        ],
      }),
    );
    const config = readConfig(
      {},
      {
        version: 1,
        runtimeConfigPath,
        logLevel: 'silent',
        gateway: {
          port: 0,
          hubAccess: {
            enabled: true,
            relayUrl: relay.url,
            relayToken: relay.hostToken,
            allowInsecureLoopbackHttp: true,
          },
        },
        storage: { dataRoot: dir },
        accounts: [{ tenantId: 'local', accountId: 'local-user', token }],
        agent: { config: { workspaceRoot: join(dir, 'agents') } },
      },
    );
    service = await startRuntimeService(config, { discoverLocalIps: () => [] });
    for (let i = 0; i < 200 && !service.hubAccess.getStatus().connected; i++) await delay(10);
    assert.ok(service.hubAccess.getStatus().connected);
    async function api(owner, path, body) {
      const result = await fetch(service.url + '/v1/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: 'Bearer ' + owner,
          'x-hh-host-credential': token,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      assert.ok(result.ok, path + ' ' + result.status);
      return result.json();
    }
    const register = async (name) =>
      api(token, 'auth/register', {
        username: name + '@example.com',
        password: randomBytes(24).toString('hex'),
      });
    const first = await register('web-one'),
      second = await register('web-two');
    const main = await api(first.token, 'conversations/main');
    const saved = [];
    await api(token, 'direct-access/settings', { enabled: true, host: '127.0.0.1', port: 0 });
    const roots = getCACertificates();
    t.after(() => setDefaultCACertificates(roots));
    setDefaultCACertificates([
      ...roots,
      await readFile(join(dir, 'auth', 'direct-access', 'tls-cert.pem'), 'utf8'),
    ]);
    const pair = async (owner, transport) => {
      const { pairingUri } = await api(owner.token, 'devices/pairing', { transport });
      const { pairCode } = parseHubPairingUri(pairingUri, { allowInsecureLoopbackHttp: true });
      const result = await openConnection(
        pairingUri.replace('hhpair://v1', '#/pair'),
        saved,
        'Original',
      );
      connections.push(result.connection);
      const { host } = result;
      assert.equal(host.accountId, owner.account.accountId);
      assert.equal(host.identity.signingKey.extractable, false);
      assert.ok(!JSON.stringify(host).includes(pairCode));
      assert.ok(!wire.join('').includes(pairCode));
      saved.push(host);
      return result;
    };
    const a = await pair(first, 'direct-e2ee'),
      b = await pair(second, 'hub');
    assert.equal(a.connection.transportKind, 'direct-e2ee');
    assert.equal(b.connection.transportKind, 'hub');
    assert.ok(a.host.encryptedRoutes.some((route) => route.transport === 'hub'));
    assert.ok(b.host.encryptedRoutes.some((route) => route.transport === 'direct-e2ee'));
    await t.test(
      'a Hub reconnect skips ICE in relay-only mode and falls back when the browser blocks it',
      async (t) => {
        const original = globalThis.RTCPeerConnection;
        const attempts = [];
        globalThis.RTCPeerConnection = class {
          constructor(config) {
            attempts.push(config);
            throw new Error('WebRTC blocked by browser policy');
          }
        };
        t.after(() => {
          if (original === undefined) delete globalThis.RTCPeerConnection;
          else globalThis.RTCPeerConnection = original;
        });
        for (const forceHubRelay of [true, false]) {
          const { connection, host } = await openConnection(b.host, saved, undefined, {
            forceHubRelay,
          });
          t.after(() => connection.close());
          assert.equal(host.deviceId, b.host.deviceId);
          assert.equal(connection.transportKind, 'hub');
          assert.equal((await connection.gateway.me()).accountId, b.host.accountId);
          await t.waitFor(() => assert.equal(attempts.length, forceHubRelay ? 0 : 1));
          if (forceHubRelay) continue;
          const { iceServers } = attempts[0];
          assert.deepEqual(iceServers, []);
        }
        // Changing just the Runtime switch must refresh the encrypted config for a saved login.
        for (const cloudflareStun of [true, false]) {
          await api(second.token, 'direct-access/settings', {
            hub: { advanced: { cloudflareStun } },
          });
          await t.waitFor(() => assert.equal(service.hubAccess.getStatus().connected, true));
          attempts.length = 0;
          const { connection, host } = await openConnection(b.host, saved);
          t.after(() => connection.close());
          assert.equal(host.deviceId, b.host.deviceId);
          assert.equal((await connection.gateway.me()).accountId, b.host.accountId);
          await t.waitFor(() => assert.equal(attempts.length, 1));
          const { iceServers } = attempts[0];
          assert.deepEqual(
            iceServers,
            cloudflareStun ? [{ urls: 'stun:stun.cloudflare.com:3478' }] : [],
          );
        }
      },
    );
    const chat = runtime(a.connection, main.agentId);
    const { conversationId } = await api(first.token, 'chat/conversations/main', {
      profileId: 'claude-code',
    });
    await chat.send(conversationId, 'TRIGGER_INLINE_IMAGE', 'inline-image-1');
    let reply;
    for (let i = 0; i < 150 && !reply; i++) {
      await delay(50);
      reply = (await chat.snapshot(conversationId)).messages.find(
        (m) => m.role === 'assistant' && m.text.includes('![Diagram]'),
      );
    }
    assert.ok(reply, 'Expected an assistant image');
    const inline = chatInlineImagePath(conversationId, reply.id, 0);
    assert.ok(reply.text.includes(`Before\n\n![Diagram](${inline})\n\nAfter`));
    assert.ok(!reply.text.includes('inline diagram.png'));
    const desktop = await api(first.token, 'chat/conversations/' + conversationId);
    const original = desktop.messages.find((m) => m.id === reply.id);
    assert.ok(!desktop.artifacts?.length && !original.attachments?.length);
    const filename = /!\[Diagram\]\(<(.+inline diagram.png)>\)/.exec(original.text)[1];
    assert.ok(
      filename.startsWith(dir.replaceAll('\\', '/')) || filename.startsWith('/private' + dir),
    );
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    await writeFile(filename, png);
    assert.deepEqual(Buffer.from(await (await chat.attachments.read(inline)).arrayBuffer()), png);
    await assert.rejects(chat.attachments.read(chatInlineImagePath(conversationId, reply.id, 1)));
    // Losing Direct must recover a running SDK subscription without a new pairing or a UI reload.
    const directReady = Promise.withResolvers(),
      hubReady = Promise.withResolvers();
    let streamOpens = 0;
    const subscription = a.connection.forAgent(main.agentId).connect({
      onState: () => {},
      onEvent(event) {
        if (event.type === 'ready') (++streamOpens === 1 ? directReady : hubReady).resolve(event);
      },
    });
    assert.equal((await directReady.promise).accountId, a.host.accountId);
    assert.equal(a.connection.transportKind, 'direct-e2ee');
    await api(token, 'direct-access/settings', { enabled: false });
    assert.equal((await hubReady.promise).accountId, a.host.accountId);
    assert.equal(a.connection.transportKind, 'hub');
    subscription.close();
    assert.equal((await a.connection.gateway.me()).accountId, a.host.accountId);
    assert.equal(a.connection.transportKind, 'hub');
    assert.equal(a.host.runtimeId, b.host.runtimeId);
    assert.notEqual(a.host.profileId, b.host.profileId);
    assert.notEqual(a.host.deviceId, b.host.deviceId);
    const fetchImpl = globalThis.fetch;
    let previous,
      replay = false;
    const intercept = t.mock.method(globalThis, 'fetch', async (url, init) => {
      const result = await fetchImpl(url, init);
      if (!replay || url !== relay.url + '/v1/relay/rpc') return result;
      if (previous) return previous;
      previous = result.clone();
      return result;
    });
    const { connection } = await openConnection(structuredClone(a.host), saved);
    connections.push(connection);
    assert.equal(connection.transportKind, 'hub');
    await assert.rejects(
      openConnection({ ...a.host, accountId: b.host.accountId }, saved),
      /identity changed/,
    );
    await assert.rejects(
      openConnection({ ...a.host, deviceId: b.host.deviceId }, saved),
      /identity changed/,
    );
    await assert.rejects(
      openConnection(a.host, [{ ...a.host, hostSignPublic: b.host.keyId }]),
      /Runtime key changed/,
    );
    assert.equal(await syncProfile(connection, ' My phone '), 'My phone');
    const { items } = await api(first.token, 'devices');
    assert.equal(items.length, 1);
    assert.equal(items[0].deviceId, a.host.deviceId);
    assert.equal(items[0].deviceName, 'My phone');
    const agentId = main.agentId;
    const web = runtime(connection, agentId);
    assert.equal((await web.conversations())[0].conversationId, main.conversationId);
    assert.equal((await web.snapshot(main.conversationId)).conversationId, main.conversationId);
    assert.equal((await web.work()).length, 3);
    assert.ok(Array.isArray(await web.feed()));
    const view = connection.forAgent(agentId);
    const ready = Promise.withResolvers();
    const stream = view.connect({
      onEvent: (e) => {
        if (e.type === 'ready') ready.resolve(e);
      },
      onState: () => {},
      onError: ready.reject,
    });
    assert.equal((await ready.promise).accountId, a.host.accountId);
    stream.close();
    const upload = await view.raw({
      method: 'POST',
      path: '/v1/chat/attachments?name=web.bin',
      bodyBase64: 'AP8=',
    });
    assert.equal(upload.status, 201);
    const path = '/v1/chat/attachments/' + JSON.parse(upload.bodyText).attachmentId + '/content';
    const blob = await web.attachments.read(path);
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [0, 255]);
    await assert.rejects(web.attachments.read('/v1/plugins'), /invalid_attachment/);
    assert.ok((await web.snapshot(conversationId)).messages.some((m) => m.text.includes(inline)));
    assert.deepEqual(Buffer.from(await (await web.attachments.read(inline)).arrayBuffer()), png);
    assert.ok(!wire.join('').includes(png.toString('base64')));
    const otherMain = await api(second.token, 'conversations/main');
    await assert.rejects(runtime(b.connection, otherMain.agentId).attachments.read(path));
    await assert.rejects(runtime(b.connection, otherMain.agentId).attachments.read(inline));
    await rm(filename);
    await assert.rejects(web.attachments.read(inline));
    replay = true;
    await connection.request('/v1/me');
    await assert.rejects(connection.request('/v1/me'), /replay_detected/);
    replay = false;
    intercept.mock.restore();
    await api(first.token, 'devices/' + a.host.deviceId + '/revoke', {});
    await assert.rejects(connection.request('/v1/me'), { status: 401 });
    assert.equal((await b.connection.gateway.me()).accountId, b.host.accountId);
    for (const value of [
      path,
      'Original',
      'My phone',
      'device-profile',
      main.conversationId,
      agentId,
    ])
      assert.equal(wire.join('').includes(value), false, value);
  },
);
