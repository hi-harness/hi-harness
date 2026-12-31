import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { startHubRelayServer } from '../../../apps/hub/dist/index.js';
import { createTestHost, createTestPeerPair } from '../../../tests/support/transport-fixture.mjs';
import {
  connectHostToHub,
  createEncryptedTransport,
  createHubRelayChannel,
  createSecureTransport,
  generateIdentity,
  pairDevice,
} from '../dist/index.js';

async function setup(
  t,
  { force, legacy, protocol = 'udp', factory, stun, stunUrl, cloudflareStun } = {},
) {
  const frames = [];
  const { createHubPeer, ends } = createTestPeerPair(protocol);
  const peer = { createHubPeer: factory ?? createHubPeer };
  const relay = await startHubRelayServer({
    host: '127.0.0.1',
    port: 0,
    forceRelay: force === 'hub',
    onWireFrame: (_, text) => frames.push(text),
  });
  const stats = async () =>
    (
      await fetch(relay.url + '/api/stats', {
        headers: { authorization: 'Bearer ' + relay.adminToken },
      })
    ).json();
  let writes = 0;
  const host = await createTestHost({
    async dispatchRpc({ body, method, path }) {
      if (method === 'POST') writes++;
      if (path === '/v1/lost') ends[0].close();
      return body ?? 'ok';
    },
    openUpstreamSync({ onEvent, cursor }) {
      onEvent({
        type: 'caught_up',
        cursor: cursor === 'position' ? 'next' : (cursor ?? 'position'),
      });
      return { close() {} };
    },
  });
  const connected = Promise.withResolvers();
  const base = { relayUrl: relay.url, allowInsecureLoopbackHttp: true };
  const agent = connectHostToHub({
    ...base,
    secureHost: host,
    relayAuthToken: relay.hostToken,
    ...(legacy === 'host' ? {} : peer),
    forceHubRelay: force === 'host',
    stun,
    stunUrl,
    cloudflareStun,
    WebSocketImpl:
      legacy === 'hub'
        ? class extends WebSocket {
            constructor(url, opts) {
              const address = new URL(url);
              address.searchParams.delete('pathVersion');
              super(address, opts);
            }
          }
        : WebSocket,
    onState(value) {
      if (value === 'connected') connected.resolve();
    },
  });
  let client;
  t.after(async () => {
    client?.close();
    agent.close();
    host.closeAll();
    await relay.close();
  });
  await connected.promise;
  const deviceIdentity = await generateIdentity();
  const invite = host.createPairInvite(base);
  const channel = createHubRelayChannel({
    ...base,
    hostId: host.hostId,
    deviceId: deviceIdentity.id,
  });
  const options = { ...invite, channel, deviceIdentity };
  await pairDevice(options);
  const paths = [];
  const reasons = [];
  const diagnostics = [];
  client = await createSecureTransport({
    ...options,
    ...(legacy === 'client'
      ? {}
      : {
          hubPeer: {
            ...peer,
            forceHubRelay: force === 'client',
            onHubPathChange(path, reason) {
              paths.push(path);
              reasons.push(reason);
            },
            onHubDiagnostic: (event) => diagnostics.push(event),
          },
        }),
  });
  assert.equal(client.channelKind, 'hub_relay');
  if (!legacy && !factory) {
    if (force) await t.waitFor(() => assert.equal(reasons.at(-1), 'forced'));
    else await t.waitFor(async () => assert.equal((await stats()).summary.pathCounts[protocol], 1));
  }
  const saved = {
    ...base,
    hostId: host.hostId,
    hostSignPublic: invite.hostSignPublic,
    deviceIdentity,
  };
  return {
    client,
    paths,
    reasons,
    diagnostics,
    frames,
    stats,
    ends,
    host,
    agent,
    saved,

    writes: () => writes,
  };
}

test('a legacy Hub sign-in can still use a saved replacement Hub before negotiation', async (t) => {
  const { saved, writes } = await setup(t, { legacy: 'host' });
  const offline = await startHubRelayServer({ host: '127.0.0.1', port: 0 });
  t.after(() => offline.close());
  const options = {
    ...saved,
    relayUrl: offline.url,
    encryptedRoutes: [{ transport: 'hub', relayUrl: saved.relayUrl }],
    createHubPeer: t.mock.fn(),
  };
  const connection = await createEncryptedTransport(options);
  t.after(() => connection.close());
  assert.equal(connection.activeUrl, saved.relayUrl);
  assert.equal(await connection.request('/v1/send', 'POST'), 'ok');
  assert.equal(writes(), 1);
  assert.equal(options.createHubPeer.mock.callCount(), 0);
  await assert.rejects(createEncryptedTransport({ ...options, forceHubRelay: true }), {
    status: 503,
  });
});

test('a negotiated relay policy does not fail over to another Hub on reconnect', async (t) => {
  const { saved, agent, stats } = await setup(t, { force: 'hub' });
  const alternate = await startHubRelayServer({ host: '127.0.0.1', port: 0 });
  t.after(() => alternate.close());
  const requests = t.mock.method(globalThis, 'fetch');
  const connection = await createEncryptedTransport({
    ...saved,
    encryptedRoutes: [{ transport: 'hub', relayUrl: alternate.url }],
    createHubPeer: t.mock.fn(),
  });
  t.after(() => connection.close());
  agent.close();
  await t.waitFor(async () => assert.equal((await stats()).summary.onlineHosts, 0));
  await assert.rejects(connection.request('/v1/read'), { status: 503 });
  assert.ok(
    !requests.mock.calls.some(({ arguments: [url] }) => String(url).startsWith(alternate.url)),
  );
});

for (const side of ['hub', 'host', 'client']) {
  test('legacy ' + side + ' keeps ordinary Hub RPC without attempting ICE', async (t) => {
    const { client, stats, ends, paths, reasons } = await setup(t, {
      legacy: side,
      cloudflareStun: true,
    });
    if (side !== 'client') assert.equal(paths.at(-1), 'relay');
    assert.equal(reasons.at(-1), undefined);
    assert.equal(await client.chat.request('/v1/read'), 'ok');
    assert.deepEqual(ends, []);
    const result = await stats();
    assert.deepEqual(result.paths, []);
    assert.equal(result.summary.activeStreams, 0);
  });
  test('force relay at ' + side + ' prevents ICE on both endpoints', async (t) => {
    const { client, stats, ends, paths, reasons } = await setup(t, {
      force: side,
      cloudflareStun: true,
    });
    assert.equal(paths.at(-1), 'relay');
    assert.equal(reasons.at(-1), 'forced');
    assert.equal(await client.chat.request('/v1/read'), 'ok');
    assert.deepEqual(ends, []);
    assert.equal((await stats()).summary.pathCounts.forced, 1);
  });
}

test('paired peers use only configured standard STUN servers', async (t) => {
  for (const [stun, urls] of [
    [undefined, []],
    [{ port: 4789 }, []],
    [{ host: '2001:db8::1' }, ['stun:[2001:db8::1]:3478']],
    [{ host: '[2001:db8::1]', port: 5349 }, ['stun:[2001:db8::1]:5349']],
    [{ host: '192.0.2.1' }, ['stun:192.0.2.1:3478']],
    [
      { host: 'ice.example.net', port: 1199 },
      ['stun:ice.example.net:1199', 'stun:stun.cloudflare.com:3478'],
    ],
  ]) {
    const { ends, stats } = await setup(t, { stun, cloudflareStun: urls.length === 2 });
    assert.equal(ends.length, 2);
    for (const peer of ends)
      assert.deepEqual(
        peer.iceServers,
        urls.map((urls) => ({ urls })),
      );
    assert.ok(!('stun' in (await stats())));
  }
});

test('a custom host cannot bypass the public STUN opt-in', async (t) => {
  for (const cloudflareStun of [false, true]) {
    const { ends, diagnostics } = await setup(t, {
      cloudflareStun,
      stun: { host: 'STUN.Cloudflare.com' },
    });
    assert.equal(ends.length, 2);
    for (const peer of ends)
      assert.deepEqual(
        peer.iceServers,
        cloudflareStun ? [{ urls: 'stun:stun.cloudflare.com:3478' }] : [],
      );
    assert.equal(
      diagnostics.find((e) => e.event === 'config').details.source,
      cloudflareStun ? 'cloudflare' : 'none',
    );
  }
});

test('explicit legacy STUN endpoints do not receive Hub credentials', async (t) => {
  const stunUrl = 'stun:external.example.org:3478';
  const { ends } = await setup(t, { stunUrl, cloudflareStun: true });
  for (const peer of ends) assert.deepEqual(peer.iceServers, [{ urls: stunUrl }]);
});

test(
  'encrypted signaling, fragmented RPC and sync over UDP recover after a lost write response',
  { timeout: 10000 },
  async (t) => {
    const { client, ends, stats, frames, writes, diagnostics } = await setup(t);
    const before = await stats();
    assert.equal(before.summary.pathCounts.udp, 1);
    // A native bridge may not reflect enqueued bytes in bufferedAmount until it yields.
    for (const { dc } of ends) {
      const send = dc.send.bind(dc);
      let buffered = 0;
      dc.send = (data) => {
        const size = Buffer.byteLength(data);
        buffered += size;
        if (buffered > 64 * 1024) throw new Error('Native send queue full');
        queueMicrotask(() => (buffered -= size));
        send(data);
      };
    }
    const bytes = randomBytes(1100000).toString('base64');
    const [echo, value] = await Promise.all([
      client.chat.request('/v1/send', 'POST', { bytes }),
      client.chat.request('/v1/read'),
    ]);
    assert.ok(echo.bytes === bytes);
    assert.equal(value, 'ok');
    const ready = Promise.withResolvers(),
      closed = Promise.withResolvers();
    client.sync(undefined, { message: ready.resolve, error: ready.reject, close: closed.resolve });
    assert.equal((await ready.promise).cursor, 'position');
    assert.equal((await stats()).summary.bytesRelayed, before.summary.bytesRelayed);
    await assert.rejects(client.chat.request('/v1/lost', 'POST', { text: 'private' }), /peer_lost/);
    await closed.promise;
    assert.equal(await client.chat.request('/v1/read'), 'ok');
    assert.equal(writes(), 2);
    const after = await stats();
    assert.equal(after.summary.pathCounts.fallback, 1);
    assert.equal(after.summary.rpcCount, before.summary.rpcCount + 1);
    assert.deepEqual(
      diagnostics.filter((e) => e.details.path).map((e) => [e.event, e.details.path]),
      [
        ['rpc.received', 'p2p'],
        ['sync.received', 'p2p'],
        ['rpc.received', 'relay'],
      ],
    );
    assert.ok(diagnostics.some((e) => e.event === 'channel.open'));
    assert.ok(diagnostics.some((e) => e.event === 'channel.close'));
    assert.doesNotMatch(
      JSON.stringify(diagnostics),
      /test-offer|test-answer|private|credential|\/v1\//,
    );
    assert(!frames.some((f) => /test-offer|test-answer|\/v1\/send|\/v1\/read/.test(f)));
  },
);

test('TCP path retries a lost GET once on the relay', async (t) => {
  const { client, stats, paths } = await setup(t, { protocol: 'tcp' });
  assert.equal(paths.at(-1), 'tcp');
  assert.equal((await stats()).summary.pathCounts.tcp, 1);
  assert.equal(await client.chat.request('/v1/lost'), 'ok');
  assert.equal(client.channelKind, 'hub_relay');
  assert.equal(paths.at(-1), 'fallback');
});

test('relay RPC and sync are usable before ICE, then sync resumes on the peer', async (t) => {
  const gate = Promise.withResolvers();
  const { createHubPeer } = createTestPeerPair('udp');
  const { client, writes, diagnostics } = await setup(t, {
    factory: async (servers) => {
      await gate.promise;
      return createHubPeer(servers);
    },
  });
  assert.equal(await client.chat.request('/v1/write', 'POST'), 'ok');
  const events = [];
  const stream = client.sync(undefined, {
    message: (event) => events.push(event),
    error: assert.fail,
    close: assert.fail,
  });
  await t.waitFor(() => assert.equal(events.length, 1));
  gate.resolve();
  await t.waitFor(() => assert.equal(events.length, 2));
  assert.deepEqual(
    events.map((e) => e.cursor),
    ['position', 'next'],
  );
  assert.deepEqual(
    diagnostics.filter((e) => e.event === 'sync.received').map((e) => e.details.path),
    ['relay', 'p2p'],
  );
  assert.equal(client.channelKind, 'hub_peer');
  stream.close();
  assert.equal(writes(), 1);
});

test('a closing data channel sends the next write over the relay exactly once', async (t) => {
  const { client, ends, stats, writes } = await setup(t);
  const before = await stats();
  // A native data channel can start closing before it dispatches the close event.
  ends[0].dc.readyState = 'closing';
  ends[0].dc.send = () => {
    throw new Error('channel closing');
  };
  assert.equal(await client.chat.request('/v1/send', 'POST'), 'ok');
  assert.equal(writes(), 1);
  assert.equal(client.channelKind, 'hub_relay');
  assert.equal((await stats()).summary.rpcCount, before.summary.rpcCount + 1);
});

for (const partial of [false, true]) {
  test(`cancelling a ${partial ? 'partially sent' : 'queued'} write prevents later delivery`, async (t) => {
    const { client, ends, writes } = await setup(t);
    const dc = ends[0].dc;
    const blocked = Promise.withResolvers();
    let sent = false;
    const send = dc.send.bind(dc);
    dc.send = (data) => {
      sent = true;
      send(data);
    };
    Object.defineProperty(dc, 'bufferedAmount', {
      configurable: true,
      get() {
        if (partial && !sent) return 0;
        blocked.resolve();
        return 1024 * 1024;
      },
    });
    const controller = new AbortController();
    const write = client.requestRaw(
      { method: 'POST', path: '/v1/send', bodyText: 'x'.repeat(32 * 1024) },
      controller.signal,
    );
    await blocked.promise;
    assert.equal(sent, partial);
    controller.abort();
    await assert.rejects(write, /aborted/i);
    Object.defineProperty(dc, 'bufferedAmount', { value: 0 });
    assert.equal(await client.chat.request('/v1/read'), 'ok');
    assert.equal(writes(), 0);
    assert.equal(client.channelKind, 'hub_peer');
    assert.equal(await client.chat.request('/v1/send', 'POST'), 'ok');
    assert.equal(writes(), 1);
  });
}

test('revocation closes the peer along with its Hub control stream', async (t) => {
  const { client, host, ends } = await setup(t);
  assert.equal(client.channelKind, 'hub_peer');
  await host.revokeDevice(client.deviceId);
  assert.equal(ends[1].dc.readyState, 'closed');
  await t.waitFor(() => assert.equal(client.channelKind, 'hub_relay'));
  await assert.rejects(client.chat.request('/v1/read'), /untrusted_device/);
});

test(
  'late peer initialization after the negotiation deadline is discarded',
  { timeout: 9000 },
  async (t) => {
    const factory = Promise.withResolvers();
    const { client, stats, paths, saved } = await setup(t, { factory: () => factory.promise });
    await t.waitFor(() => assert.equal(paths.at(-1), 'fallback'), { timeout: 6000 });
    assert.equal(await client.chat.request('/v1/read'), 'ok');
    const closed = Promise.withResolvers();
    factory.resolve({ close: closed.resolve });
    await closed.promise;
    await t.waitFor(async () => assert.equal((await stats()).summary.pathCounts.fallback, 1));
    const createHubPeer = t.mock.fn();
    const cooled = await createEncryptedTransport({ ...saved, createHubPeer });
    t.after(() => cooled.close());
    assert.equal(await cooled.request('/v1/read'), 'ok');
    await t.waitFor(async () => assert.equal((await stats()).summary.pathCounts.fallback, 2));
    assert.equal(createHubPeer.mock.callCount(), 0);
    const forced = await createEncryptedTransport({ ...saved, createHubPeer, forceHubRelay: true });
    forced.close();
    const retry = await createEncryptedTransport({ ...saved, createHubPeer });
    t.after(() => retry.close());
    await t.waitFor(() => assert.equal(createHubPeer.mock.callCount(), 1));
  },
);
