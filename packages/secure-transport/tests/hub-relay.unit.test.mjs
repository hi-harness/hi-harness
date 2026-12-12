import { createTestHost } from '../../../tests/support/transport-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { startHubRelayServer } from '../../../apps/hub/dist/index.js';
import {
  generateIdentity,
  createSecureTransport,
  connectHostToHub,
  createHubRelayChannel,
  pairDevice,
} from '../dist/index.js';

test(
  'role isolation, opaque RPC, binary transfer, live sync and revocation',
  { timeout: 15000 },
  async (t) => {
    const frames = [];
    const relay = await startHubRelayServer({
      host: '127.0.0.1',
      port: 0,
      onWireFrame: (kind, frame) => frames.push([kind, frame]),
    });
    let agent, client;
    t.after(async () => {
      client?.close();
      agent?.close();
      await relay.close();
    });
    const runtimeToken = 'Bearer ' + randomBytes(32).toString('hex');
    const secret = 'private chat content';
    const cursor = 'private cursor';
    let content;
    const mockGateway = {
      async request(authorization, input) {
        assert.equal(authorization, runtimeToken);
        if (input.path === '/v1/chat/attachments') {
          content = input.bodyBase64;
          return { status: 201, headers: {}, bodyText: 'uploaded' };
        }
        if (input.responseType === 'base64')
          return { status: 200, headers: {}, bodyBase64: content };
        return input.body;
      },
      sync({ cursor: received, onEvent }) {
        assert.equal(received, cursor);
        onEvent({ type: 'caught_up', cursor });
        return { close() {} };
      },
    };
    const host = await createTestHost({
      dispatchRpc: (input) => mockGateway.request(runtimeToken, input),
      openUpstreamSync: mockGateway.sync,
    });
    const api = (path, token, method = 'GET') =>
      fetch(relay.url + path, { method, headers: { authorization: 'Bearer ' + token } });
    const kick = '/api/hosts/' + host.hostId + '/disconnect';
    assert.equal((await api('/healthz', '')).status, 200);
    assert.equal((await api('/api/stats', relay.hostToken)).status, 401);
    assert.equal((await api(kick, relay.hostToken, 'POST')).status, 401);
    const rejected = (token) =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(
          relay.url.replace('http', 'ws') +
            '/v1/relay/host?hostId=' +
            host.hostId +
            '&token=' +
            token,
        );
        socket.on('unexpected-response', (_, response) => {
          response.resume();
          resolve(response.statusCode);
        });
        socket.on('error', reject);
      });
    assert.equal(await rejected(relay.adminToken), 401);
    assert.equal(await rejected(relay.hostToken), 401);
    const connected = Promise.withResolvers(),
      reconnected = Promise.withResolvers();
    let connections = 0;
    const policy = { allowInsecureLoopbackHttp: true };
    agent = connectHostToHub({
      ...policy,
      relayUrl: relay.url,
      secureHost: host,
      relayAuthToken: relay.hostToken,
      reconnectDelayMs: 25,
      onState(state) {
        if (state === 'connected') (++connections === 1 ? connected : reconnected).resolve();
      },
    });
    await connected.promise;
    assert.equal((await (await api('/api/stats', relay.adminToken)).json()).summary.onlineHosts, 1);
    const invite = host.createPairInvite({ relayUrl: relay.url });
    const deviceIdentity = await generateIdentity();
    const channel = createHubRelayChannel({ ...invite, ...policy, deviceId: deviceIdentity.id });
    const options = { ...invite, channel, deviceIdentity, deviceName: 'private phone' };
    await pairDevice(options);
    client = await createSecureTransport(options);
    assert.deepEqual(await client.chat.request('/v1/chat', 'POST', { text: secret }), {
      text: secret,
    });
    const bytes = randomBytes(1100000).toString('base64');
    assert.equal(
      (await client.requestRaw({ method: 'POST', path: '/v1/chat/attachments', bodyBase64: bytes }))
        .status,
      201,
    );
    const download = await client.requestRaw({
      method: 'GET',
      path: '/v1/chat/attachments/id/content',
      responseType: 'base64',
    });
    assert.ok(download.bodyBase64 === bytes);
    const ready = Promise.withResolvers(),
      closed = Promise.withResolvers();
    client.sync(cursor, { message: ready.resolve, error: ready.reject, close: closed.resolve });
    assert.deepEqual(await ready.promise, { type: 'caught_up', cursor });
    await host.revokeDevice(deviceIdentity.id);
    await closed.promise;
    await assert.rejects(client.chat.request('/v1/me'), /untrusted_device/);
    for (const kind of ['c2h_rpc', 'h2c_rpc', 'host_ws', 'c2h_stream', 'h2c_stream'])
      assert.ok(frames.some(([direction]) => direction === kind));
    for (const [, frame] of frames)
      for (const value of [
        secret,
        'private phone',
        cursor,
        bytes.slice(0, 64),
        '/v1/chat',
        invite.pairCode,
        'pairCode',
        'Bearer',
        runtimeToken.slice(7),
      ])
        assert.ok(!frame.includes(value));
    assert.equal((await api(kick, relay.adminToken, 'POST')).status, 200);
    await reconnected.promise;
  },
);
test('IP quota applies across requests', async (t) => {
  const relay = await startHubRelayServer({ host: '127.0.0.1', port: 0, maxRequestsPerMinute: 1 });
  t.after(() => relay.close());
  const request = () => fetch(relay.url + '/v1/relay/rpc', { method: 'POST', body: '{}' });
  assert.equal((await request()).status, 400);
  assert.equal((await request()).status, 429);
});
