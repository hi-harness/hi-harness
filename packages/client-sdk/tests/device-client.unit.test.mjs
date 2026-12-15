import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDeviceClient,
  createGatewayClient,
  loginDevice,
  pairDevice,
  pairWithTicket,
  parsePairingUri,
} from '../dist/index.js';

function encodePayload(payload) {
  return 'hhpair://v1?d=' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

const VALID_FP = 'A'.repeat(43);
const FUTURE_EXP = Math.floor(Date.now() / 1000) + 300;

test('parsePairingUri enforces strict pin vs ca trust modes and HTTPS endpoints', () => {
  const pinUri = encodePayload({
    v: 1,
    rid: 'rt-123',
    name: 'My Mac',
    code: 'secret-code-123',
    trustMode: 'pin',
    fp: VALID_FP,
    eps: ['https://192.168.1.10:7443', 'https://203.0.113.10:7443'],
    exp: FUTURE_EXP,
  });
  const parsedPin = parsePairingUri(pinUri);
  assert.equal(parsedPin.version, 1);
  assert.equal(parsedPin.runtimeId, 'rt-123');
  assert.equal(parsedPin.hostName, 'My Mac');
  assert.equal(parsedPin.pairingCode, 'secret-code-123');
  assert.equal(parsedPin.trustMode, 'pin');
  assert.equal(parsedPin.tlsFingerprintSha256, VALID_FP);
  assert.deepEqual(parsedPin.endpoints, ['https://192.168.1.10:7443', 'https://203.0.113.10:7443']);
  assert.equal(parsedPin.expiresAt, new Date(FUTURE_EXP * 1000).toISOString());

  const caUri = encodePayload({
    v: 1,
    rid: 'rt-456',
    name: 'Cloud Host',
    code: 'secret-code-456',
    trustMode: 'ca',
    eps: ['https://hh.example.com'],
    exp: FUTURE_EXP,
  });
  const parsedCa = parsePairingUri(caUri);
  assert.equal(parsedCa.trustMode, 'ca');
  assert.equal(parsedCa.tlsFingerprintSha256, undefined);
  assert.deepEqual(parsedCa.endpoints, ['https://hh.example.com']);

  // Pinned ticket without fingerprint must be rejected.
  assert.throws(
    () =>
      parsePairingUri(
        encodePayload({
          v: 1,
          rid: 'rt-1',
          name: 'Mac',
          code: 'c',
          trustMode: 'pin',
          eps: ['https://127.0.0.1:7443'],
          exp: FUTURE_EXP,
        }),
      ),
    /fingerprint/i,
  );

  // CA ticket carrying a fingerprint must be rejected (no silent mixed mode).
  assert.throws(
    () =>
      parsePairingUri(
        encodePayload({
          v: 1,
          rid: 'rt-1',
          name: 'Mac',
          code: 'c',
          trustMode: 'ca',
          fp: VALID_FP,
          eps: ['https://hh.example.com'],
          exp: FUTURE_EXP,
        }),
      ),
    /must not carry a pinned fingerprint/i,
  );

  // Plain HTTP endpoints must be rejected.
  assert.throws(
    () =>
      parsePairingUri(
        encodePayload({
          v: 1,
          rid: 'rt-1',
          name: 'Mac',
          code: 'c',
          trustMode: 'pin',
          fp: VALID_FP,
          eps: ['http://192.168.1.10:7443'],
          exp: FUTURE_EXP,
        }),
      ),
    /HTTPS origin/i,
  );

  // Non-v1 scheme must be rejected.
  assert.throws(() => parsePairingUri('https://example.com/?d=abc'), /scheme/i);
});

test('pairDevice, pairWithTicket, and loginDevice enforce HTTPS, redirect=error, trustMode, and runtimeId matching', async () => {
  const seenInits = [];
  const okFetch = async (_url, init) => {
    seenInits.push(init);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        runtimeId: 'rt-expected',
        token: 'tok',
        account: { accountId: 'a1' },
        agent: { agentId: 'ag1' },
        device: { deviceId: 'dev-1' },
      }),
    };
  };

  // 0. Redirects must never be followed (redirect: 'error' + explicit 3xx rejection).
  const redirect307Fetch = async (_url, init) => {
    assert.equal(init?.redirect, 'error');
    return { ok: false, status: 307, json: async () => ({}) };
  };
  await assert.rejects(
    () =>
      pairDevice(
        'https://hh.example.com',
        { pairingCode: 'p', deviceName: 'Phone', platform: 'ios' },
        { trustMode: 'ca', expectedRuntimeId: 'rt-expected', fetch: redirect307Fetch },
      ),
    /Redirects are not allowed/i,
  );
  await assert.rejects(
    () =>
      loginDevice(
        'https://hh.example.com',
        { username: 'a@example.com', password: 'pw', deviceName: 'Phone', platform: 'ios' },
        { trustMode: 'ca', fetch: redirect307Fetch },
      ),
    /Redirects are not allowed/i,
  );

  // 1. Plaintext HTTP must be rejected for both pairDevice and loginDevice.
  await assert.rejects(
    () =>
      pairDevice(
        'http://192.168.1.10:7443',
        { pairingCode: 'p', deviceName: 'Phone', platform: 'ios' },
        { trustMode: 'ca', expectedRuntimeId: 'rt-expected', fetch: okFetch },
      ),
    /requires HTTPS/i,
  );
  await assert.rejects(
    () =>
      loginDevice(
        'http://192.168.1.10:7443',
        { username: 'a@example.com', password: 'pw', deviceName: 'Phone', platform: 'ios' },
        { fetch: okFetch, allowInsecureLoopbackHttp: true },
      ),
    /requires HTTPS/i,
  );

  // 2. Pin mode without custom pinned fetch or without valid fingerprint must fail.
  await assert.rejects(
    () =>
      pairDevice(
        'https://192.168.1.10:7443',
        { pairingCode: 'p', deviceName: 'Phone', platform: 'ios' },
        { trustMode: 'pin', tlsFingerprintSha256: VALID_FP, expectedRuntimeId: 'rt-expected' },
      ),
    /custom fetch adapter/i,
  );
  await assert.rejects(
    () =>
      pairDevice(
        'https://192.168.1.10:7443',
        { pairingCode: 'p', deviceName: 'Phone', platform: 'ios' },
        {
          trustMode: 'pin',
          tlsFingerprintSha256: 'short',
          expectedRuntimeId: 'rt-expected',
          fetch: okFetch,
        },
      ),
    /valid SHA-256 SPKI fingerprint/i,
  );

  // 3. CA mode carrying a pinned fingerprint must fail.
  await assert.rejects(
    () =>
      pairDevice(
        'https://hh.example.com',
        { pairingCode: 'p', deviceName: 'Phone', platform: 'ios' },
        {
          trustMode: 'ca',
          tlsFingerprintSha256: VALID_FP,
          expectedRuntimeId: 'rt-expected',
          fetch: okFetch,
        },
      ),
    /must not specify a pinned fingerprint/i,
  );

  // 4. Server response runtimeId mismatch must be rejected.
  await assert.rejects(
    () =>
      pairDevice(
        'https://192.168.1.10:7443',
        { pairingCode: 'p', deviceName: 'Phone', platform: 'ios' },
        {
          trustMode: 'pin',
          tlsFingerprintSha256: VALID_FP,
          expectedRuntimeId: 'rt-other',
          fetch: okFetch,
        },
      ),
    /runtimeId mismatch/i,
  );

  // 5. pairWithTicket enforces endpoint membership, expiry, pin transport, and runtimeId match.
  const pinTicket = parsePairingUri(
    encodePayload({
      v: 1,
      rid: 'rt-expected',
      name: 'Mac',
      code: 'secret',
      trustMode: 'pin',
      fp: VALID_FP,
      eps: ['https://192.168.1.10:7443'],
      exp: FUTURE_EXP,
    }),
  );
  await assert.rejects(
    () =>
      pairWithTicket(
        pinTicket,
        'https://evil.example:7443',
        { deviceName: 'iPhone', platform: 'ios' },
        { fetch: okFetch, pinnedFingerprint: VALID_FP },
      ),
    /not listed in the pairing ticket/i,
  );
  await assert.rejects(
    () =>
      pairWithTicket(
        pinTicket,
        'https://192.168.1.10:7443',
        { deviceName: 'iPhone', platform: 'ios' },
        { fetch: okFetch, pinnedFingerprint: 'B'.repeat(43) },
      ),
    /does not match pairing ticket fingerprint/i,
  );
  await assert.rejects(
    () =>
      pairWithTicket(pinTicket, 'https://192.168.1.10:7443', {
        deviceName: 'iPhone',
        platform: 'ios',
      }),
    /custom fetch adapter/i,
  );
  const pairedPin = await pairWithTicket(
    pinTicket,
    'https://192.168.1.10:7443',
    { deviceName: 'iPhone', platform: 'ios' },
    { fetch: okFetch, pinnedFingerprint: VALID_FP },
  );
  assert.equal(pairedPin.runtimeId, 'rt-expected');
  assert.equal(seenInits.at(-1)?.redirect, 'error');

  const expiredTicket = parsePairingUri(
    encodePayload({
      v: 1,
      rid: 'rt-expected',
      name: 'Mac',
      code: 'secret',
      trustMode: 'ca',
      eps: ['https://hh.example.com'],
      exp: Math.floor(Date.now() / 1000) - 60,
    }),
  );
  await assert.rejects(
    () =>
      pairWithTicket(
        expiredTicket,
        'https://hh.example.com',
        { deviceName: 'iPhone', platform: 'ios' },
        { fetch: okFetch },
      ),
    /expired/i,
  );
});

test('GatewayClient and device onboarding work without AbortSignal.timeout or crypto.randomUUID (Hermes compat)', async () => {
  const originalTimeout = AbortSignal.timeout;
  const originalRandomUUID = globalThis.crypto.randomUUID;
  Object.defineProperty(AbortSignal, 'timeout', {
    value: undefined,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    value: undefined,
    configurable: true,
    writable: true,
  });

  try {
    const captured = [];
    const fakeFetch = async (url, init) => {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      captured.push({
        url: String(url),
        method: init?.method,
        body: parsedBody,
        signal: init?.signal,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          runtimeId: 'rt-1',
          tenantId: 't1',
          accountId: 'a1',
          principalId: 'p1',
        }),
      };
    };

    const client = createGatewayClient({
      baseUrl: 'https://127.0.0.1:7443',
      token: 'dev-token',
      fetch: fakeFetch,
    });
    const me = await client.me();
    assert.equal(me.accountId, 'a1');

    await client.createAgent('Mobile Agent');
    await client.create('New Chat');
    await client.send('conv-1', 'hello');

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    assert.match(captured[1].body.clientAgentId, uuidRegex);
    assert.match(captured[2].body.clientConversationId, uuidRegex);
    assert.match(captured[3].body.clientMessageId, uuidRegex);
    assert.ok(captured[0].signal instanceof AbortSignal);

    await pairDevice(
      'https://127.0.0.1:7443',
      { pairingCode: 'pcode', deviceName: 'iPhone', platform: 'ios' },
      {
        trustMode: 'pin',
        tlsFingerprintSha256: VALID_FP,
        expectedRuntimeId: 'rt-1',
        fetch: fakeFetch,
      },
    );
    await loginDevice(
      'https://127.0.0.1:7443',
      { username: 'a@example.com', password: 'pw', deviceName: 'Pixel', platform: 'android' },
      {
        trustMode: 'pin',
        tlsFingerprintSha256: VALID_FP,
        expectedRuntimeId: 'rt-1',
        fetch: fakeFetch,
      },
    );
    assert.equal(captured[4].url, 'https://127.0.0.1:7443/v1/devices/pair');
    assert.equal(captured[5].url, 'https://127.0.0.1:7443/v1/devices/login');

    const calls = [];
    const devClient = createDeviceClient({
      request: async (path, method = 'GET', body) => {
        calls.push({ path, method, body });
        return { ok: true, items: [], revoked: true };
      },
    });
    await devClient.directAccessStatus();
    await devClient.updateDirectAccess({ enabled: true });
    await devClient.updateHubAccess({ enabled: false });
    assert.deepEqual(calls.at(-1).body, { hub: { enabled: false } });
    await devClient.createPairing({ endpoint: 'https://203.0.113.10:7443' });
    await devClient.clearPairing();
    await devClient.listDevices();
    await devClient.revokeDevice('dev/1');
    await devClient.logout();
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      [
        'GET /v1/direct-access/status',
        'POST /v1/direct-access/settings',
        'POST /v1/direct-access/settings',
        'POST /v1/devices/pairing',
        'POST /v1/devices/pairing/clear',
        'GET /v1/devices',
        'POST /v1/devices/dev%2F1/revoke',
        'POST /v1/auth/logout',
      ],
    );
  } finally {
    Object.defineProperty(AbortSignal, 'timeout', {
      value: originalTimeout,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      value: originalRandomUUID,
      configurable: true,
      writable: true,
    });
  }
});

test('Gateway preserves the caller deadline, explicit host credential and short error codes', async () => {
  const { signal } = new AbortController();
  const client = createGatewayClient({
    baseUrl: 'https://localhost:7443',
    token: 'account',
    fetch: async (_url, init) => {
      assert.equal(init.signal, signal);
      const headers = new Headers(init.headers);
      assert.equal(headers.get('Authorization'), 'Bearer account');
      assert.equal(headers.get('X-HH-Host-Credential'), 'host');
      return Response.json({ error: 'pairing_invalid' }, { status: 401 });
    },
  });
  await assert.rejects(
    client.request('POST', '/v1/devices/pairing', {}, signal, { 'X-HH-Host-Credential': 'host' }),
    { code: 'pairing_invalid', status: 401 },
  );
});
