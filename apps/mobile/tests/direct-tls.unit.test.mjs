import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDirectE2eeChannel,
  DirectTlsError,
  assertSecureDirectUrl,
  assertValidDirectTlsTrust,
  createDirectTlsFetchWithNative,
  createDirectTlsSyncTransportWithNative,
} from '../dist/transport/direct-tls-core.js';

const VALID_PIN = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function createMockNative() {
  const calls = {
    requests: [],
    cancelled: [],
    openedSockets: [],
    sentFrames: [],
    closedSockets: [],
  };
  const listeners = new Map();
  let nextResponse = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    bodyText: '{"ok":true}',
  };

  const emit = (eventName, payload) => {
    for (const fn of listeners.get(eventName) ?? []) fn(payload);
  };

  const nativeModule = {
    async request(options) {
      calls.requests.push(options);
      if (typeof nextResponse === 'function') return nextResponse(options);
      return nextResponse;
    },
    cancelRequest(requestId) {
      calls.cancelled.push(requestId);
    },
    async openSocket(options) {
      calls.openedSockets.push(options);
      return true;
    },
    async sendSocket(socketId, text) {
      calls.sentFrames.push({ socketId, text });
      return true;
    },
    closeSocket(socketId, code, reason) {
      calls.closedSockets.push({ socketId, code, reason });
    },
    clearTrustSessions() {},
    addListener(eventName, listener) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName).add(listener);
      return {
        remove() {
          listeners.get(eventName)?.delete(listener);
        },
      };
    },
  };

  return {
    nativeModule,
    calls,
    emit,
    setNextResponse(res) {
      nextResponse = res;
    },
  };
}

test('assertValidDirectTlsTrust strictly separates pin and ca modes', () => {
  assert.doesNotThrow(() =>
    assertValidDirectTlsTrust({ trustMode: 'pin', tlsFingerprintSha256: VALID_PIN }),
  );
  assert.doesNotThrow(() => assertValidDirectTlsTrust({ trustMode: 'ca' }));
  assert.throws(
    () => assertValidDirectTlsTrust({ trustMode: 'pin', tlsFingerprintSha256: 'short' }),
    DirectTlsError,
  );
  assert.throws(
    () => assertValidDirectTlsTrust({ trustMode: 'ca', tlsFingerprintSha256: VALID_PIN }),
    DirectTlsError,
  );
});

test('createDirectTlsFetchWithNative enforces HTTPS, blocks redirects, and wires AbortSignal', async () => {
  const { nativeModule, calls, setNextResponse } = createMockNative();
  const pinnedFetch = createDirectTlsFetchWithNative(nativeModule, {
    trustMode: 'pin',
    tlsFingerprintSha256: VALID_PIN,
  });

  // Plaintext HTTP rejected
  await assert.rejects(
    () => pinnedFetch('http://192.168.1.10:7443/v1/me'),
    (err) => err instanceof DirectTlsError && err.code === 'insecure_scheme',
  );

  // Normal HTTPS JSON succeeds with pin forwarded
  const res = await pinnedFetch('https://192.168.1.10:7443/v1/me', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok' },
    body: '{"hello":1}',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(calls.requests[0].trustMode, 'pin');
  assert.equal(calls.requests[0].pinnedFingerprint, VALID_PIN);

  // HTTP 307 redirect blocked
  setNextResponse({ status: 307, headers: { location: 'https://evil.example' }, bodyText: '' });
  await assert.rejects(
    () => pinnedFetch('https://192.168.1.10:7443/v1/devices/login', { method: 'POST' }),
    (err) => err instanceof DirectTlsError && err.code === 'redirect_blocked',
  );

  // AbortSignal triggers cancelRequest
  const controller = new AbortController();
  setNextResponse(
    (opts) =>
      new Promise((_resolve, reject) => {
        setTimeout(() => {
          controller.abort();
          reject({ code: 'aborted', message: 'cancelled' });
        }, 5);
        assert.ok(opts.requestId);
      }),
  );
  await assert.rejects(
    () => pinnedFetch('https://192.168.1.10:7443/v1/status', { signal: controller.signal }),
    (err) => err instanceof DirectTlsError && err.code === 'aborted',
  );
  assert.equal(calls.cancelled.length, 1);
});

test('createDirectTlsSyncTransportWithNative sends auth frame on open and forwards messages', async () => {
  const { nativeModule, calls, emit } = createMockNative();
  assert.throws(
    () => assertSecureDirectUrl('ws://192.168.1.10:7443/v1/sync', 'wss:'),
    DirectTlsError,
  );

  const transport = createDirectTlsSyncTransportWithNative(
    nativeModule,
    'https://192.168.1.10:7443',
    { trustMode: 'pin', tlsFingerprintSha256: VALID_PIN },
    { token: 'dev-secret', agentId: 'agent-1', mode: 'invalidate' },
  );

  const received = [];
  let closedCount = 0;
  const socket = transport('cursor-42', {
    message: (msg) => received.push(msg),
    close: () => closedCount++,
    error: (err) => assert.fail(`unexpected error: ${err.message}`),
  });

  await Promise.resolve();
  assert.equal(calls.openedSockets.length, 1);
  const { socketId, url, trustMode, pinnedFingerprint } = calls.openedSockets[0];
  assert.equal(url, 'wss://192.168.1.10:7443/v1/sync');
  assert.equal(trustMode, 'pin');
  assert.equal(pinnedFingerprint, VALID_PIN);

  emit('onSocketOpen', { socketId });
  await Promise.resolve();
  assert.equal(calls.sentFrames.length, 1);
  assert.deepEqual(JSON.parse(calls.sentFrames[0].text), {
    type: 'auth',
    token: 'dev-secret',
    agentId: 'agent-1',
    mode: 'invalidate',
    cursor: 'cursor-42',
  });

  // Messages for other sockets are ignored
  emit('onSocketMessage', { socketId: 'other-id', data: '{"type":"ready"}' });
  emit('onSocketMessage', { socketId, data: '{"type":"ready"}' });
  assert.deepEqual(received, [{ type: 'ready' }]);

  socket.ping();
  assert.equal(JSON.parse(calls.sentFrames[1].text).type, 'ping');

  socket.close();
  assert.equal(calls.closedSockets.length, 1);
  assert.equal(closedCount, 0);
});

test('iOS trust challenge cancellation is distinct from a caller abort', async () => {
  const { nativeModule, setNextResponse } = createMockNative();
  const request = createDirectTlsFetchWithNative(nativeModule, {
    trustMode: 'pin',
    tlsFingerprintSha256: VALID_PIN,
  });
  setNextResponse(() => {
    throw Object.assign(new Error('Request aborted'), { code: 'aborted' });
  });
  await assert.rejects(request('https://test.example'), { code: 'tls_interrupted' });
  await assert.rejects(request('https://test.example', { signal: AbortSignal.abort() }), {
    code: 'aborted',
  });
});

test('Direct E2EE applies the same trust to native RPC and unwrapped sync frames', async () => {
  for (const pin of [VALID_PIN, undefined]) {
    const { nativeModule, calls, emit } = createMockNative();
    const channel = createDirectE2eeChannel(
      nativeModule,
      'https://server.example',
      'host',
      'device',
      pin,
    );
    const hello = { type: 'client_hello' };
    await channel.exchange(hello);
    const request = calls.requests[0];
    assert.equal(request.url, 'https://server.example/v1/e2ee/rpc');
    assert.deepEqual(JSON.parse(request.bodyText), hello);
    const frames = [];
    const stream = channel.openStream({
      onOpen: () => stream.send(hello),
      onFrame: (frame) => frames.push(frame),
      onError: assert.fail,
      onClose: assert.fail,
    });
    const socket = calls.openedSockets[0];
    assert.equal(socket.url, 'wss://server.example/v1/e2ee/stream');
    for (const options of [socket, request]) {
      assert.equal(options.trustMode, pin ? 'pin' : 'ca');
      assert.equal(options.pinnedFingerprint, pin);
    }
    const { socketId } = socket;
    emit('onSocketOpen', { socketId });
    assert.deepEqual(calls.sentFrames, [{ socketId, text: JSON.stringify(hello) }]);
    emit('onSocketMessage', { socketId, data: '{"type":"server_hello"}' });
    stream.close();
    emit('onSocketMessage', { socketId, data: '{}' });
    assert.deepEqual(frames, [{ type: 'server_hello' }]);
  }
});
