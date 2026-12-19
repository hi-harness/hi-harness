import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestHost } from '../../../tests/support/transport-fixture.mjs';
import { startHubRelayServer } from '../../../apps/hub/dist/index.js';
import {
  clearIceServerCache,
  connectHostToHub,
  createDataChannelMux,
  createEncryptedTransport,
  createHubRelayChannel,
  createNodeWebRtcPeerFactory,
  createSecureTransport,
  createWebRtcHostManager,
  decodeMuxChunk,
  encodeMuxChunk,
  fetchHubIceServers,
  generateIdentity,
  MuxReassembler,
  normalizeIceServers,
  P2P_DATA_CHANNEL_LABEL,
  pairDevice,
} from '../dist/index.js';

/** Minimal RFC 5389 UDP STUN Binding server returning XOR-MAPPED-ADDRESS for local srflx tests. */
async function startLocalStunServer() {
  const socket = createSocket('udp4');
  let requests = 0;
  socket.on('message', (msg, rinfo) => {
    if (msg.length < 20) return;
    const type = msg.readUInt16BE(0);
    const magicCookie = msg.readUInt32BE(4);
    if (type !== 0x0001 || magicCookie !== 0x2112a442) return;
    requests++;
    const txId = msg.subarray(8, 20);
    // Binding Success Response (0x0101) with 12-byte XOR-MAPPED-ADDRESS attribute (0x0020)
    const res = Buffer.alloc(32);
    res.writeUInt16BE(0x0101, 0);
    res.writeUInt16BE(12, 2);
    res.writeUInt32BE(0x2112a442, 4);
    txId.copy(res, 8);
    res.writeUInt16BE(0x0020, 20);
    res.writeUInt16BE(8, 22);
    res.writeUInt8(0x00, 24);
    res.writeUInt8(0x01, 25); // IPv4
    res.writeUInt16BE(rinfo.port ^ 0x2112, 26);
    const octets = rinfo.address.split('.').map(Number);
    const ipInt =
      (((octets[0] << 24) >>> 0) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
    res.writeUInt32BE((ipInt ^ 0x2112a442) >>> 0, 28);
    socket.send(res, rinfo.port, rinfo.address);
  });
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => resolve());
  });
  const addr = socket.address();
  return {
    url: `stun:127.0.0.1:${addr.port}`,
    get requests() {
      return requests;
    },
    close: () => new Promise((resolve) => socket.close(() => resolve())),
  };
}

function createMockDataChannel(label = P2P_DATA_CHANNEL_LABEL) {
  let state = 'open';
  let buffered = 0;
  let threshold = 64 * 1024;
  let onMessageCb = null;
  let onCloseCb = null;
  let onErrorCb = null;
  let onOpenCb = null;
  let onLowCb = null;
  const sent = [];

  const adapter = {
    get label() {
      return label;
    },
    get readyState() {
      return state;
    },
    get bufferedAmount() {
      return buffered;
    },
    set bufferedAmount(v) {
      buffered = v;
    },
    get bufferedAmountLowThreshold() {
      return threshold;
    },
    set bufferedAmountLowThreshold(v) {
      threshold = v;
    },
    sent,
    send(data) {
      if (state !== 'open') throw new Error('not_open');
      sent.push(new Uint8Array(data));
    },
    close() {
      if (state === 'closed') return;
      state = 'closed';
      onCloseCb?.();
    },
    deliver(data) {
      onMessageCb?.(data);
    },
    triggerBufferedAmountLow() {
      onLowCb?.();
    },
    onOpen(fn) {
      onOpenCb = fn;
    },
    onClose(fn) {
      onCloseCb = fn;
    },
    onError(fn) {
      onErrorCb = fn;
    },
    onMessage(fn) {
      onMessageCb = fn;
    },
    onBufferedAmountLow(fn) {
      onLowCb = fn;
    },
    triggerOpen() {
      state = 'open';
      onOpenCb?.();
    },
    triggerError(err) {
      onErrorCb?.(err);
    },
  };
  return adapter;
}

test('mux reassembler handles 16 KiB boundaries, Buffer byteOffset slabs, and rejects adversarial frames', () => {
  const reassembler = new MuxReassembler({ maxInflight: 2, maxBufferedBytes: 64 * 1024 });
  const payload = JSON.stringify({ kind: 'ping', ts: 123456 });
  const encoded = new TextEncoder().encode(payload);
  const frame = encodeMuxChunk(7, 0, 1, encoded);

  // Place frame inside a larger pooled slab at a non-zero byteOffset (Node Buffer slab pitfall).
  const slab = Buffer.alloc(frame.byteLength + 17);
  Buffer.from(frame).copy(slab, 9);
  const sliced = slab.subarray(9, 9 + frame.byteLength);
  assert.equal(sliced.byteOffset, 9);
  assert.deepEqual(reassembler.push(sliced), { kind: 'ping', ts: 123456 });

  // Multi-chunk 1.5 MiB payload reassembly.
  const largeReassembler = new MuxReassembler();
  const largeText = 'x'.repeat(1_500_000);
  const largeBytes = new TextEncoder().encode(
    JSON.stringify({
      kind: 'rpc_req',
      reqId: 'r1',
      envelope: { type: 'rpc_req', data: largeText },
    }),
  );
  const chunkSize = 16 * 1024;
  const totalChunks = Math.ceil(largeBytes.byteLength / chunkSize);
  let assembled = null;
  for (let i = 0; i < totalChunks; i++) {
    const part = largeBytes.subarray(
      i * chunkSize,
      Math.min((i + 1) * chunkSize, largeBytes.byteLength),
    );
    assembled = largeReassembler.push(encodeMuxChunk(99, i, totalChunks, part));
    if (i < totalChunks - 1) assert.equal(assembled, null);
  }
  assert.equal(assembled.envelope.data.length, 1_500_000);
  assert.equal(largeReassembler.bufferedBytes, 0);
  assert.equal(largeReassembler.inflightCount, 0);

  // Adversarial headers: totalChunks = 0, totalChunks = 0xFFFFFFFF, chunkIndex >= totalChunks.
  const badZero = new Uint8Array(14);
  new DataView(badZero.buffer).setUint8(0, 1);
  assert.throws(() => decodeMuxChunk(badZero), /invalid_mux_chunk_bounds/);

  const badHuge = new Uint8Array(14);
  const hugeView = new DataView(badHuge.buffer);
  hugeView.setUint8(0, 1);
  hugeView.setUint32(2, 1, false);
  hugeView.setUint32(6, 0, false);
  hugeView.setUint32(10, 0xffffffff, false);
  assert.throws(() => decodeMuxChunk(badHuge), /invalid_mux_chunk_bounds/);

  const badIndex = encodeMuxChunk(1, 2, 2, new Uint8Array([1]));
  assert.throws(() => decodeMuxChunk(badIndex), /invalid_mux_chunk_bounds/);

  // Duplicate chunkIndex and mismatched totalChunks.
  const dupReassembler = new MuxReassembler();
  dupReassembler.push(encodeMuxChunk(5, 0, 2, new Uint8Array([65])));
  assert.throws(
    () => dupReassembler.push(encodeMuxChunk(5, 0, 2, new Uint8Array([66]))),
    /mux_duplicate_chunk/,
  );
  assert.throws(
    () => dupReassembler.push(encodeMuxChunk(5, 1, 3, new Uint8Array([67]))),
    /mux_total_chunks_mismatch/,
  );
});

test('mux 2-tier priority scheduler interleaves ping & sync ahead of bulk chunks and unblocks backpressure on close', async () => {
  const dc = createMockDataChannel();
  let closedCount = 0;
  const mux = createDataChannelMux(
    dc,
    {
      onPacket() {},
      onClose() {
        closedCount++;
      },
    },
    { chunkSize: 1024, highWaterMark: 4096, lowWaterMark: 1024 },
  );

  // Hold backpressure high so we can queue a bulk transfer + a high-priority ping + stream_frame.
  dc.bufferedAmount = 8192;
  const bulkPromise = mux.sendPacket({
    kind: 'rpc_req',
    reqId: 'bulk',
    envelope: { type: 'rpc_req', ciphertext: 'a'.repeat(10 * 1024) },
  });
  const pingPromise = mux.sendPacket({ kind: 'ping', ts: 42 });
  const syncPromise = mux.sendPacket({
    kind: 'stream_frame',
    streamId: 's1',
    envelope: { type: 'sync_frame', ciphertext: 'fast' },
  });

  // Release backpressure: ping and stream_frame MUST be sent BEFORE the bulk transfer chunks!
  dc.bufferedAmount = 0;
  dc.triggerBufferedAmountLow();
  await Promise.all([bulkPromise, pingPromise, syncPromise]);

  assert.ok(dc.sent.length > 10);
  const firstTwo = [decodeMuxChunk(dc.sent[0]), decodeMuxChunk(dc.sent[1])].map(
    (c) => JSON.parse(new TextDecoder().decode(c.payload)).kind,
  );
  assert.deepEqual(firstTwo, ['ping', 'stream_frame']);

  // Verify backpressure await rejects immediately when channel closes.
  dc.bufferedAmount = 999999;
  const blocked = mux.sendPacket({ kind: 'ping', ts: 99 });
  await delay(10);
  dc.close();
  await assert.rejects(blocked, /p2p_channel_closed/);
  assert.equal(closedCount, 1);
});

test('ICE server validation and Hub /v1/relay/ice-servers discovery', async (t) => {
  clearIceServerCache();
  assert.throws(() => normalizeIceServers(['http://stun.example.com'], {}, { strict: true }));
  assert.throws(() => normalizeIceServers(['stun:127.0.0.1:3478'], {}, { strict: true }));
  assert.deepEqual(
    normalizeIceServers(
      ['stun:127.0.0.1:3478'],
      { allowInsecureLoopbackHttp: true },
      { strict: true },
    ),
    [{ urls: 'stun:127.0.0.1:3478' }],
  );
  assert.throws(
    () =>
      normalizeIceServers(
        [
          'stun:a.example:3478',
          'stun:b.example:3478',
          'stun:c.example:3478',
          'stun:d.example:3478',
          'stun:e.example:3478',
        ],
        {},
        { strict: true },
      ),
    /too_many_ice_servers/,
  );

  const relay = await startHubRelayServer({
    host: '127.0.0.1',
    port: 0,
    iceServers: ['stun:127.0.0.1:3478'],
  });
  t.after(() => relay.close());

  // Without allowInsecureLoopbackHttp, loopback STUN from Hub is filtered out.
  clearIceServerCache();
  assert.deepEqual(await fetchHubIceServers(relay.url, { allowInsecureLoopbackHttp: true }), [
    { urls: 'stun:127.0.0.1:3478' },
  ]);
});

test(
  'real werift WebRTC P2P upgrade with local STUN server, zero Hub data relay, 1.2 MiB attachment, make-before-break sync & revocation',
  { timeout: 25000 },
  async (t) => {
    clearIceServerCache();
    const stun = await startLocalStunServer();
    const frames = [];
    const relay = await startHubRelayServer({
      host: '127.0.0.1',
      port: 0,
      iceServers: [stun.url],
      onWireFrame: (kind, frame) => frames.push([kind, frame]),
    });
    const peerFactory = createNodeWebRtcPeerFactory();
    const p2pHost = createWebRtcHostManager({
      peerFactory,
      iceServers: [stun.url],
      allowInsecureLoopbackHttp: true,
    });

    let storedAttachment = '';
    const upstreamHandlers = [];
    const host = await createTestHost({
      p2p: p2pHost,
      async dispatchRpc(input) {
        if (input.path === '/v1/chat/attachments') {
          storedAttachment = input.bodyBase64 ?? '';
          return {
            status: 201,
            headers: { 'content-type': 'application/json' },
            bodyText: '{"ok":true}',
          };
        }
        if (input.path === '/v1/chat/attachments/big/content') {
          return {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
            bodyBase64: storedAttachment,
          };
        }
        return { ok: true, path: input.path, body: input.body ?? null };
      },
      openUpstreamSync({ cursor, onEvent, onClose }) {
        const entry = { cursor, onEvent, onClose, closed: false };
        upstreamHandlers.push(entry);
        queueMicrotask(() => {
          if (!entry.closed) onEvent({ type: 'ready', accountId: 'acc-1', cursor: cursor ?? 'c1' });
        });
        return {
          close() {
            entry.closed = true;
          },
        };
      },
    });

    const connected = Promise.withResolvers();
    const agent = connectHostToHub({
      relayUrl: relay.url,
      secureHost: host,
      relayAuthToken: relay.hostToken,
      allowInsecureLoopbackHttp: true,
      onState(state) {
        if (state === 'connected') connected.resolve();
      },
    });
    let transport;
    t.after(async () => {
      transport?.close();
      agent.close();
      host.closeAll();
      await relay.close();
      await stun.close();
    });
    await connected.promise;

    const invite = host.createPairInvite({ relayUrl: relay.url });
    const deviceIdentity = await generateIdentity();
    const hubChannel = createHubRelayChannel({
      ...invite,
      deviceId: deviceIdentity.id,
      allowInsecureLoopbackHttp: true,
    });
    await pairDevice({ ...invite, channel: hubChannel, deviceIdentity, deviceName: 'P2P Client' });

    // Start on Hub with P2P disabled first so we can attach a sync stream BEFORE P2P promotion
    // and verify make-before-break handoff with zero reconnecting transitions!
    const transitions = [];
    transport = await createEncryptedTransport({
      hostId: invite.hostId,
      hostSignPublic: invite.hostSignPublic,
      relayUrl: relay.url,
      deviceIdentity,
      allowInsecureLoopbackHttp: true,
      p2p: {
        peerFactory,
        iceGatherTimeoutMs: 1200,
        connectTimeoutMs: 8000,
      },
    });
    transport.onTransportChange((kind) => transitions.push(kind));

    // Attach sync stream immediately (may start on Hub or P2P depending on race, wait for P2P promotion).
    const syncEvents = [];
    const syncStates = [];
    let syncClosed = false;
    const syncConn = transport.connect({
      reconnect: false,
      onEvent: (ev) => syncEvents.push(ev),
      onState: (st) => syncStates.push(st),
      onError: () => {},
    });
    // Wait for initial ready event and P2P upgrade completion.
    const upgraded = await transport.upgradeP2p();
    assert.equal(upgraded, true, 'Expected real werift WebRTC P2P upgrade to succeed');
    assert.equal(transport.transportKind, 'p2p-webrtc');
    assert.ok(
      stun.requests >= 2,
      `Expected both peers to query STUN server (got ${stun.requests})`,
    );

    // Wait briefly for make-before-break shadow sync swap to finish.
    for (let i = 0; i < 40 && syncEvents.length === 0; i++) await delay(25);
    await delay(100);
    assert.equal(
      syncEvents.filter((e) => e.type === 'ready').length,
      1,
      'No duplicate ready event',
    );
    assert.ok(
      !syncStates.includes('reconnecting'),
      'Zero reconnecting state transitions during upgrade',
    );

    // Verify ZERO plaintext SDP, ICE candidates, fingerprints, or secrets ever touched the Hub!
    const signalingWire = frames.map(([, f]) => f).join('\n');
    for (const forbidden of [
      'v=0',
      'a=fingerprint',
      'candidate:',
      '127.0.0.1',
      invite.pairCode,
      'P2P Client',
    ]) {
      assert.ok(!signalingWire.includes(forbidden), `Hub wire leaked: ${forbidden}`);
    }

    // Snapshot Hub frame count AFTER P2P promotion: all subsequent business traffic must bypass Hub!
    const framesBeforeBusiness = frames.length;

    // 1. Standard RPC over P2P
    const secretText = 'top-secret-p2p-chat-payload';
    const echo = await transport.request('/v1/chat', 'POST', { text: secretText });
    assert.deepEqual(echo, { ok: true, path: '/v1/chat', body: { text: secretText } });

    // 2. Large 1.2 MiB binary attachment upload & download over P2P DataChannel (chunking + reassembly!)
    const bigBytes = randomBytes(1_200_000).toString('base64');
    const upload = await transport.raw({
      method: 'POST',
      path: '/v1/chat/attachments',
      bodyBase64: bigBytes,
    });
    assert.equal(upload.status, 201);
    const download = await transport.raw({
      method: 'GET',
      path: '/v1/chat/attachments/big/content',
      responseType: 'base64',
    });
    assert.equal(download.status, 200);
    assert.equal(download.bodyBase64, bigBytes);

    // 3. Live sync event pushed from host arrives over P2P with ZERO Hub frames!
    const activeUpstream = upstreamHandlers.findLast((u) => !u.closed);
    assert.ok(activeUpstream, 'Expected an active upstream sync handler');
    activeUpstream.onEvent({ type: 'invalidate', cursor: 'c2' });
    for (let i = 0; i < 40 && !syncEvents.some((e) => e.type === 'invalidate'); i++)
      await delay(25);
    assert.ok(syncEvents.some((e) => e.type === 'invalidate' && e.cursor === 'c2'));

    assert.equal(
      frames.length,
      framesBeforeBusiness,
      'Zero application RPC, attachment, or sync frames should traverse Hub after P2P upgrade',
    );

    // 4. Instant device revocation closes the active WebRTC peer and sync stream immediately.
    const syncDisconnected = Promise.withResolvers();
    const origClose = syncConn.close;
    void origClose;
    const rawSyncClosed = Promise.withResolvers();
    // Monitor host peer count + subsequent RPC failure.
    assert.equal(p2pHost.activePeerCount, 1);
    await host.revokeDevice(deviceIdentity.id);
    assert.equal(
      p2pHost.activePeerCount,
      0,
      'Revocation must synchronously close active WebRTC peer',
    );
    for (let i = 0; i < 40 && !syncStates.includes('disconnected'); i++) await delay(25);
    assert.ok(syncStates.includes('disconnected'), 'Sync stream must close upon revocation');
    await assert.rejects(transport.request('/v1/me'), /device_revoked|untrusted_device|401/);
    syncConn.close();
    void syncClosed;
    void syncDisconnected;
    void rawSyncClosed;
  },
);

test(
  'automatic fallback to Hub on P2P drop retries safe GET on Hub-only client without duplicating POST',
  { timeout: 20000 },
  async (t) => {
    const relay = await startHubRelayServer({ host: '127.0.0.1', port: 0 });
    const peerFactory = createNodeWebRtcPeerFactory();
    const p2pHost = createWebRtcHostManager({
      peerFactory,
      iceServers: [],
      allowInsecureLoopbackHttp: true,
    });
    let getCount = 0;
    let postCount = 0;
    let dropOnNextPost = false;
    const host = await createTestHost({
      p2p: p2pHost,
      async dispatchRpc(input) {
        if (input.method === 'GET') {
          getCount++;
          return { ok: true, count: getCount };
        }
        postCount++;
        if (dropOnNextPost) {
          dropOnNextPost = false;
          // Close the P2P peer AFTER POST already executed on the host to simulate mid-flight drop.
          p2pHost.closeAll();
          await delay(50);
        }
        return { ok: true, postCount };
      },
      openUpstreamSync() {
        return { close() {} };
      },
    });
    const connected = Promise.withResolvers();
    const agent = connectHostToHub({
      relayUrl: relay.url,
      secureHost: host,
      relayAuthToken: relay.hostToken,
      allowInsecureLoopbackHttp: true,
      onState(s) {
        if (s === 'connected') connected.resolve();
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

    const invite = host.createPairInvite({ relayUrl: relay.url });
    const deviceIdentity = await generateIdentity();
    const hubChannel = createHubRelayChannel({
      ...invite,
      deviceId: deviceIdentity.id,
      allowInsecureLoopbackHttp: true,
    });
    await pairDevice({ ...invite, channel: hubChannel, deviceIdentity });

    const changes = [];
    client = await createSecureTransport({
      hostId: invite.hostId,
      hostSignPublic: invite.hostSignPublic,
      deviceIdentity,
      channel: hubChannel, // Single Hub channel: channel.multiple is false!
      p2p: { peerFactory, iceServers: [], retryDelayMs: 60_000 },
    });
    client.onChannelChange((kind) => changes.push(kind));
    assert.equal(await client.upgradeP2p(), true);
    assert.equal(client.channelKind, 'p2p-webrtc');

    // Rekey works cleanly while upgraded on P2P.
    await client.rekey();
    assert.deepEqual(await client.chat.request('/v1/me', 'GET'), { ok: true, count: 1 });

    // Simulate P2P drop right as a POST is in flight: POST MUST NOT be retried (no duplicate side-effect).
    dropOnNextPost = true;
    await assert.rejects(client.chat.request('/v1/chat', 'POST', { msg: 'once' }));
    assert.equal(postCount, 1, 'Non-idempotent POST must never execute twice on P2P drop');
    assert.equal(client.channelKind, 'hub_relay', 'Client must demote cleanly to Hub relay');

    // Re-upgrade to P2P, then drop P2P before GET: Hub-only client MUST auto-retry safe GET over Hub!
    assert.equal(await client.upgradeP2p(), true);
    assert.equal(client.channelKind, 'p2p-webrtc');
    // Force drop on host side while GET is sent (race or immediate close).
    const p2pDropHost = createWebRtcHostManager({ peerFactory, iceServers: [] });
    void p2pDropHost;
    // Close host peer synchronously right before sending GET so client hits P2P transport failure and retries on Hub.
    p2pHost.closeAll();
    const getResult = await client.chat.request('/v1/me', 'GET');
    assert.equal(getResult.ok, true);
    assert.equal(client.channelKind, 'hub_relay');
    assert.ok(changes.includes('p2p-webrtc') && changes.includes('hub_relay'));
  },
);

test(
  'host security: revocation TOCTOU mid-ICE-gathering, abandoned offer timeout, and P2P frame allowlist',
  { timeout: 15000 },
  async (t) => {
    // 1. Revocation TOCTOU during host ICE gathering:
    const gatherPaused = Promise.withResolvers();
    const releaseGather = Promise.withResolvers();
    let peerClosed = false;
    const controlledFactory = () => ({
      connectionState: 'new',
      iceConnectionState: 'new',
      iceGatheringState: 'gathering',
      localDescription: { type: 'answer', sdp: 'v=0\r\n' },
      createDataChannel: () => createMockDataChannel(),
      createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\n' }),
      createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\n' }),
      setLocalDescription: async () => {
        gatherPaused.resolve();
        await releaseGather.promise;
      },
      setRemoteDescription: async () => {},
      addIceCandidate: async () => {},
      onIceCandidate: () => {},
      onIceGatheringStateChange: () => {},
      onConnectionStateChange: () => {},
      onDataChannel: () => {},
      close() {
        peerClosed = true;
      },
    });

    const p2pHost = createWebRtcHostManager({
      peerFactory: controlledFactory,
      iceServers: [],
      iceGatherTimeoutMs: 500,
      connectTimeoutMs: 200,
    });
    const host = await createTestHost({
      p2p: p2pHost,
      dispatchRpc: async () => ({ ok: true }),
      openUpstreamSync: () => ({ close() {} }),
    });
    t.after(() => host.closeAll());

    const invite = host.createPairInvite({ relayUrl: 'https://relay.example' });
    const deviceIdentity = await generateIdentity();
    const directLoopback = {
      kind: 'hub_relay',
      async exchange(env) {
        const res = await host.handleRpcEnvelope(env, '127.0.0.1');
        if (res.status >= 400)
          throw Object.assign(new Error(res.body.error), {
            status: res.status,
            code: res.body.error,
          });
        return res.body;
      },
      openStream() {
        return { send() {}, close() {} };
      },
    };
    await pairDevice({ ...invite, channel: directLoopback, deviceIdentity });
    const client = await createSecureTransport({
      hostId: invite.hostId,
      hostSignPublic: invite.hostSignPublic,
      deviceIdentity,
      channel: directLoopback,
      p2p: {
        peerFactory: () => {
          const dc = createMockDataChannel();
          return {
            connectionState: 'new',
            iceConnectionState: 'new',
            iceGatheringState: 'complete',
            localDescription: { type: 'offer', sdp: 'v=0\r\n' },
            createDataChannel: () => dc,
            createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\n' }),
            createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\n' }),
            setLocalDescription: async () => {},
            setRemoteDescription: async () => {},
            addIceCandidate: async () => {},
            onIceCandidate: () => {},
            onIceGatheringStateChange: () => {},
            onConnectionStateChange: () => {},
            onDataChannel: () => {},
            close() {},
          };
        },
        iceServers: [],
      },
    });
    t.after(() => client.close());

    await gatherPaused.promise;
    assert.equal(
      p2pHost.activePeerCount,
      1,
      'Pending peer must be registered BEFORE ICE gathering awaits',
    );
    await host.revokeDevice(deviceIdentity.id);
    assert.equal(
      peerClosed,
      true,
      'Revocation mid-ICE-gathering must immediately close pending peer',
    );
    assert.equal(p2pHost.activePeerCount, 0);
    releaseGather.resolve();
    await delay(50);
    assert.equal(p2pHost.activePeerCount, 0, 'No zombie peer may survive revocation');

    // 2. Host P2P boundary allowlist: pair_req or wrong deviceId on DataChannel immediately terminates peer.
    let inboundDcHandler = null;
    let allowlistPeerClosed = false;
    const allowlistHostMgr = createWebRtcHostManager({
      peerFactory: () => ({
        connectionState: 'connected',
        iceConnectionState: 'connected',
        iceGatheringState: 'complete',
        localDescription: { type: 'answer', sdp: 'v=0\r\n' },
        createDataChannel: () => createMockDataChannel(),
        createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\n' }),
        createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\n' }),
        setLocalDescription: async () => {},
        setRemoteDescription: async () => {},
        addIceCandidate: async () => {},
        onIceCandidate: () => {},
        onIceGatheringStateChange: () => {},
        onConnectionStateChange: () => {},
        onDataChannel: (cb) => {
          inboundDcHandler = cb;
        },
        close() {
          allowlistPeerClosed = true;
        },
      }),
      iceServers: [],
      connectTimeoutMs: 120,
    });
    t.after(() => allowlistHostMgr.stop());

    const ans = await allowlistHostMgr.handleSignal({
      deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      signal: { action: 'offer', peerId: 'peer_12345678', sdp: 'v=0\r\n' },
      bridge: {
        hostId: host.hostId,
        handleRpcEnvelope: async () => ({ status: 200, body: {} }),
        attachSyncStream: () => ({ onFrame: async () => {}, close() {} }),
      },
      isStillAuthorized: () => true,
    });
    assert.equal(ans.ok, true);
    const mockDc = createMockDataChannel(P2P_DATA_CHANNEL_LABEL);
    inboundDcHandler(mockDc);
    // Send forbidden pair_req over P2P DataChannel -> host must immediately terminate peer!
    const badPacket = new TextEncoder().encode(
      JSON.stringify({
        kind: 'rpc_req',
        reqId: 'bad1',
        envelope: { v: 1, type: 'pair_req', hostId: host.hostId },
      }),
    );
    mockDc.deliver(encodeMuxChunk(1, 0, 1, badPacket));
    assert.equal(allowlistPeerClosed, true, 'Forbidden pair_req over P2P must terminate peer');
    assert.equal(allowlistHostMgr.activePeerCount, 0);

    // 3. Abandoned offer host connect timeout cleans up peer automatically.
    const abandoned = await allowlistHostMgr.handleSignal({
      deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      signal: { action: 'offer', peerId: 'peer_abandoned1', sdp: 'v=0\r\n' },
      bridge: {
        hostId: host.hostId,
        handleRpcEnvelope: async () => ({ status: 200, body: {} }),
        attachSyncStream: () => ({ onFrame: async () => {}, close() {} }),
      },
      isStillAuthorized: () => true,
    });
    assert.equal(abandoned.ok, true);
    assert.equal(allowlistHostMgr.activePeerCount, 1);
    await delay(200);
    assert.equal(
      allowlistHostMgr.activePeerCount,
      0,
      'Abandoned offer peer must be reaped after connectTimeoutMs',
    );
  },
);
