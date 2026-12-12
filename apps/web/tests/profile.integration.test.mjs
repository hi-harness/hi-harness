import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pair, connect, parseHubPairingUri } from '../src/hub-e2ee.ts';
import { detectDeviceInfo, syncProfile } from '../src/device-info.ts';
import { probeHost } from '../src/availability.ts';
import { runtime, extractMedia } from '../src/runtime.ts';
import { createHubRelayChannel } from '../src/channel.ts';
import { relay } from './relay.mjs';
const encode = (invite) => Buffer.from(JSON.stringify(invite)).toString('base64url');

test('device detection uses model, browser and client hints', () => {
  assert.deepEqual(
    detectDeviceInfo({ userAgent: 'iPhone; CPU iPhone OS 18_0 like Mac OS X Safari/605' }),
    { defaultName: 'iPhone · Safari', deviceModel: 'iPhone (iOS 18 · Safari)' },
  );
  for (const [userAgent, name] of [
    ['Android 14; Pixel 8 Pro Build/1) Chrome/120 Safari', 'Pixel 8 Pro · Chrome'],
    ['Android 13; SM-G42) MicroMessenger', 'SM-G42 · WeChat'],
    ['iPad; CPU OS 16_1 DingTalk', 'iPad · DingTalk'],
    ['Macintosh Chrome/138 Safari', 'Mac · Chrome'],
    ['Windows NT Chrome/120 Edg/120', 'Windows · Edge'],
    ['Linux Firefox/130', 'Linux · Firefox'],
  ])
    assert.equal(detectDeviceInfo({ userAgent }).defaultName, name);
  assert.equal(
    detectDeviceInfo({
      userAgentData: { platform: 'Android', model: 'HONOR 70', brands: [{ brand: 'Chromium' }] },
    }).defaultName,
    'HONOR 70 · Chrome',
  );
});

test('Direct requires an exclusive endpoint and uses unwrapped HTTPS/WSS frames', async (t) => {
  const { invite } = await relay(t);
  const { relayUrl, ...ticket } = invite;
  const directUrl = 'https://192.168.0.3:7444';
  const direct = { ...ticket, transport: 'direct-e2ee', directUrl };
  const pinned = { ...direct, tlsFingerprintSha256: 'A'.repeat(43) };
  assert.deepEqual(
    parseHubPairingUri('https://app.example/sub/#/pair?d=' + encode(pinned)),
    pinned,
  );
  assert.deepEqual(parseHubPairingUri('hhpair://v1?d=' + encode(pinned)), pinned);
  for (const invalid of [
    { ...direct, tlsFingerprintSha256: 'invalid' },
    { ...invite, tlsFingerprintSha256: pinned.tlsFingerprintSha256 },
    { ...pinned, unexpected: true },
  ])
    assert.throws(() => parseHubPairingUri('#/pair?d=' + encode(invalid)));
  assert.deepEqual(parseHubPairingUri('hhpair://v1?d=' + encode(direct)), direct);
  assert.throws(() =>
    parseHubPairingUri('#/pair?d=' + encode({ ...direct, directUrl: 'http://192.168.0.3' })),
  );
  assert.throws(() => parseHubPairingUri('#/pair?d=' + encode({ ...direct, relayUrl })));
  assert.throws(() => createHubRelayChannel({ ...direct, relayUrl }), /invalid_direct_origin/);
  const channel = createHubRelayChannel({
    ...direct,
    fetchImpl: async (url, init) => {
      assert.equal(url, directUrl + '/v1/e2ee/rpc');
      assert.deepEqual(JSON.parse(init.body), { type: 'pair_req' });
      return Response.json({ type: 'pair_ack' });
    },
    WebSocketImpl: class {
      constructor(url) {
        assert.equal(url, 'wss://192.168.0.3:7444/v1/e2ee/stream');
      }
    },
  });
  assert.deepEqual(await channel.exchange({ type: 'pair_req' }), { type: 'pair_ack' });
  channel.openStream({}).close();
});

test('Hub status and direct health probes distinguish offline hosts from connection errors', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url);
    return Response.json({ ok: true, online: false });
  });
  assert.equal(await probeHost({ relayUrl: 'https://relay.example', hostId: 'abc' }), 'offline');
  assert.equal(await probeHost({ directUrl: 'https://lan.example', hostId: 'abc' }), 'online');
  assert.deepEqual(urls, [
    'https://relay.example/v1/relay/host-status?hostId=abc',
    'https://lan.example/healthz',
  ]);
  assert.equal(await probeHost({}), 'disconnected');
});

test('encrypted profile sync, image extraction and binary decoding', async (t) => {
  const calls = [];
  const { invite, wire } = await relay(t, {
    onRequest: (req) => {
      calls.push(req);
      return req.raw
        ? { status: 200, headers: { 'content-type': 'image/png' }, bodyBase64: 'AP8=' }
        : { ok: true };
    },
  });
  const host = await pair('#/pair?d=' + encode(invite), 'Original');
  const hub = await connect(host);
  t.after(() => hub.close());
  assert.equal(await syncProfile(hub, ' My phone '), 'My phone');
  assert.equal(calls[0].path, '/v1/client/device-profile');
  assert.equal(calls[0].body.deviceName, 'My phone');
  const path = '/v1/chat/attachments/abc/content';
  const { items, text } = extractMedia({
    text: 'hello![image](' + path + ')![preview](/v1/chat/conversations/c/artifacts/a/preview)',
    attachments: [
      { attachmentId: 'abc', name: 'sample.png', mimeType: 'image/png' },
      { name: 'file.pdf', contentPath: '/v1/chat/attachments/pdf/content' },
    ],
  });
  assert.equal(text, 'hello');
  assert.deepEqual(
    items.map((i) => i.image),
    [true, false, true],
  );
  const image = await runtime(hub, 'agent').attachments.read(items[0].path);
  assert.equal(image.type, 'image/png');
  assert.deepEqual([...new Uint8Array(await image.arrayBuffer())], [0, 255]);
  assert.equal(calls[1].responseType, 'base64');
  assert.equal(calls[1].headers['x-agent-id'], 'agent');
  for (const value of [path, 'Original', 'My phone', 'device-profile'])
    assert.ok(!wire.join('').includes(value));
});

test(
  'sync pings after 15 seconds and reconnects when no pong arrives',
  { timeout: 5000 },
  async (t) => {
    const ping = Promise.withResolvers(),
      ready = Promise.withResolvers();
    const { invite } = await relay(t, { onPing: ping.resolve });
    const hub = await connect(await pair('#/pair?d=' + encode(invite)));
    t.after(() => hub.close());
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    const states = [];
    hub.subscribe('agent', ready.resolve, (state) => states.push(state));
    await ready.promise;
    t.mock.timers.tick(15000);
    await ping.promise;
    t.mock.timers.tick(15000);
    assert.equal(states.at(-1), 'reconnecting');
  },
);
