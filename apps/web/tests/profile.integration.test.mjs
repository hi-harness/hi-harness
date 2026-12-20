import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHubRelayChannel,
  probeHost,
  parseHubPairingUri,
  generateIdentity,
} from '@hi-harness/secure-transport/client';
import { randomBytes } from 'node:crypto';
import { detectDeviceInfo } from '../dist/device-info.js';
import { extractMedia } from '../dist/runtime.js';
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
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push([options.method, url]);
    return Response.json({ ok: true, online: false });
  });
  assert.equal(await probeHost({ relayUrl: 'https://relay.example', hostId: 'abc' }), 'offline');
  assert.equal(await probeHost({ directUrl: 'https://lan.example', hostId: 'abc' }), 'online');
  assert.deepEqual(urls, [
    ['GET', 'https://relay.example/v1/relay/host-status?hostId=abc'],
    ['OPTIONS', 'https://lan.example/v1/e2ee/rpc'],
  ]);
  assert.equal(await probeHost({}), 'disconnected');
});

test('Web media extraction uses only SDK media paths', () => {
  const path = '/v1/chat/attachments/abc/content';
  const { items, text } = extractMedia({
    text: 'hello![image](' + path + ')![preview](/v1/chat/conversations/c/artifacts/a/preview)',
    attachments: [
      { attachmentId: 'abc', name: 'sample.png', mimeType: 'image/png' },
      { name: 'file.pdf', attachmentId: 'pdf', kind: 'file' },
    ],
  });
  assert.equal(text, 'hello');
  assert.deepEqual(
    items.map((i) => i.image),
    [true, false, true],
  );
  for (const path of [
    '/v1/plugins',
    'https://other.example/v1/chat/attachments/abc/content',
    '/v1/chat/attachments/../content',
  ]) {
    assert.deepEqual(extractMedia({ text: '![x](' + path + ')' }).items, []);
  }
});
