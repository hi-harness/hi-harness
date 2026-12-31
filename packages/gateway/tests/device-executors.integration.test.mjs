import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createLocalCaAndLeafCert } from '../../../tests/support/local-cert.mjs';
import { startGateway, startHubLoopbackGateway, createDeviceExecutors } from '../dist/index.js';
import { statusCodes } from '../dist/http.js';

const owner = {
  principalId: 'owner',
  scope: { tenantId: 'tenant', accountId: 'owner', agentId: 'main' },
};
const auth = {
  type: 'auth',
  version: 1,
  agentId: 'main',
  token: 'local',
  adapter: 'example',
  platform: 'macos',
  name: 'Mac',
};
const paired = {
  deviceId: 'existing',
  deviceName: 'Phone',
  grantSource: 'pairing',
  platform: 'android',
};
const response = (ws, id, result = { ok: true }) =>
  ws.send(JSON.stringify({ version: 1, id, result }));
const reply = (ws, requestId, result = { ok: true }) =>
  ws.send(JSON.stringify({ version: 1, requestId, result }));
const next = async (ws) =>
  JSON.parse((await once(ws, 'message', { signal: AbortSignal.timeout(3000) }))[0].toString());

async function setup(t, listPaired) {
  const devices = createDeviceExecutors(listPaired);
  const lifetime = new AbortController();
  let valid = true;
  const deps = {
    status: { execution: 'external' },
    deviceExecutors: devices,
    authenticate: async (token) => {
      if (!valid || !['local', 'paired'].includes(token)) throw new Error('invalid');
      return owner;
    },
    authenticateExecutor: async (token) => {
      return {
        context: await deps.authenticate(token),
        device: token === 'paired' ? paired : null,
      };
    },
  };
  const options = { host: '127.0.0.1', port: 0 };
  const local = await startGateway(options, deps);
  t.after(() => local.close());
  const connect = async (gateway = local, update = {}, ca) => {
    const ws = new WebSocket(gateway.url.replace(/^http/, 'ws') + '/v1/devices/executor', { ca });
    await once(ws, 'open');
    ws.send(JSON.stringify({ ...auth, ...update }));
    return ws;
  };
  const client = devices.client(owner, 'example', lifetime.signal);
  return {
    devices,
    deps,
    connect,
    client,
    lifetime,
    expire: () => {
      valid = false;
    },
    options,
  };
}

async function multiplexed(t) {
  const setupResult = await setup(t);
  const ws = await setupResult.connect(undefined, { multiplex: true });
  assert.equal((await next(ws)).type, 'ready');
  const [{ id }] = await setupResult.client.list();
  const invoke = (type, signal) => setupResult.client.invoke(id, { type }, signal);
  return { ...setupResult, ws, invoke };
}

test('one screen, one control and two urgent RPCs can finish in any order within eight slots', async (t) => {
  const { ws, invoke } = await multiplexed(t);
  const calls = [];
  const frames = [];
  const hold = async (type) => {
    calls.push(invoke(type));
    const frame = await next(ws);
    assert.equal(frame.action.type, type);
    frames.push(frame);
  };
  const busy = (type) =>
    assert.rejects(invoke(type), (error) => {
      assert.equal(statusCodes[error.code], 503);
      assert.equal(error.message, 'device_busy');
      return true;
    });
  await hold('capture');
  await busy('preview');
  await hold('key');
  await busy('touch_move');
  await hold('hardware_status');
  await hold('status');
  await busy('hardware_status');
  for (let i = 0; i < 4; i++) await hold('signaling');
  await busy('voice');
  assert.equal(new Set(frames.map((frame) => frame.requestId)).size, 8);
  for (let i = frames.length - 1; i >= 0; i--)
    reply(ws, frames[i].requestId, { ok: true, index: i });
  assert.deepEqual(
    (await Promise.all(calls)).map((r) => r.index),
    [0, 1, 2, 3, 4, 5, 6, 7],
  );
  const again = invoke('observe');
  reply(ws, (await next(ws)).requestId);
  assert.deepEqual(await again, { ok: true });
});

test('an interrupt cancels a control awaiting authorization before it can reach the wire', async (t) => {
  const { ws, invoke, deps } = await multiplexed(t);
  const delayed = Promise.withResolvers();
  t.mock.method(deps, 'authenticate', () => delayed.promise, { times: 1 });
  const control = invoke('tap');
  const stop = invoke('estop');
  assert.deepEqual(await control, { ok: false, error: 'cancelled' });
  const frame = await next(ws);
  assert.equal(frame.action.type, 'estop');
  assert.equal((await invoke('key')).error, 'cancelled');
  reply(ws, frame.requestId);
  assert.equal((await stop).ok, true);
  delayed.resolve(owner);
  const probe = invoke('hardware_status');
  const following = await next(ws);
  assert.equal(following.action.type, 'hardware_status');
  reply(ws, following.requestId);
  assert.equal((await probe).ok, true);
});

test('interrupts take priority over polls even during authorization and ignore late poll replies', async (t) => {
  const { ws, invoke, deps } = await multiplexed(t);
  const delayed = Promise.withResolvers();
  t.mock.method(deps, 'authenticate', () => delayed.promise, { times: 1 });
  const first = invoke('status');
  const second = invoke('status');
  const poll = await next(ws);
  assert.equal(poll.action.type, 'status');
  const stop = invoke('estop');
  const interrupt = await next(ws);
  assert.equal(interrupt.action.type, 'estop');
  assert.deepEqual(await first, { ok: false, error: 'cancelled' });
  delayed.resolve(owner);
  const messages = [];
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  const takeover = invoke('takeover');
  await once(ws, 'message');
  assert.equal(messages[0].cancel, poll.requestId);
  assert.deepEqual(await second, { ok: false, error: 'cancelled' });
  reply(ws, poll.requestId, { ok: true, stale: true });
  assert.equal((await invoke('key')).error, 'cancelled');
  await assert.rejects(invoke('status'), /device_busy/);
  reply(ws, interrupt.requestId);
  assert.deepEqual(await stop, { ok: true });
  assert.equal(messages[1].action.type, 'takeover');
  reply(ws, messages[1].requestId);
  assert.deepEqual(await takeover, { ok: true });
  const fresh = invoke('status');
  reply(ws, (await next(ws)).requestId);
  assert.deepEqual(await fresh, { ok: true });
});

test('sharing stop cancels dispatched control and ignores its late success', async (t) => {
  const { ws, invoke } = await multiplexed(t);
  const control = invoke('key');
  const key = await next(ws);
  const stop = invoke('stop');
  const frame = await next(ws);
  assert.equal(frame.action.type, 'stop');
  assert.deepEqual(await control, { ok: false, error: 'cancelled' });
  reply(ws, key.requestId, { ok: true, performed: true });
  reply(ws, frame.requestId, { ok: true, status: 'stopped' });
  assert.deepEqual(await stop, { ok: true, status: 'stopped' });
});

test('concurrent cancellations tolerate multiple late replies without affecting other RPCs', async (t) => {
  const { ws, invoke } = await multiplexed(t);
  const controller = new AbortController();
  const action = invoke('tap', controller.signal);
  const first = await next(ws);
  const screen = invoke('capture', controller.signal);
  const second = await next(ws);
  const status = invoke('hardware_status');
  const third = await next(ws);
  const cancellations = [];
  ws.on('message', (data) => cancellations.push(JSON.parse(data.toString()).cancel));
  controller.abort();
  await Promise.all([assert.rejects(action, /unknown/), assert.rejects(screen, /unknown/)]);
  for (const { requestId } of [second, first]) reply(ws, requestId, { ok: true, stale: true });
  reply(ws, third.requestId);
  assert.deepEqual(await status, { ok: true });
  assert.deepEqual(cancellations.sort(), [first.requestId, second.requestId].sort());
});

for (const end of ['disconnect', 'timeout']) {
  test('device ' + end + ' rejects all calls and removes their abort listeners', async (t) => {
    const { ws, invoke, client, lifetime } = await multiplexed(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const listeners = () => getEventListeners(lifetime.signal, 'abort').length;
    const before = listeners();
    const calls = [];
    for (const type of ['screenshot', 'click', 'hardware_status', 'voice']) {
      calls.push(assert.rejects(invoke(type), /unknown/));
      await next(ws);
    }
    assert.equal(listeners(), before + calls.length);
    const closed = once(ws, 'close');
    if (end === 'disconnect') ws.terminate();
    else t.mock.timers.tick(20_000);
    await Promise.all([...calls, closed]);
    assert.equal(listeners(), before);
    assert.deepEqual(await client.list(), []);
  });
}

test('two paired iPhones isolate identical request IDs, responses and disconnects', async (t) => {
  const { deps, connect, client } = await setup(t);
  const gateway = await startHubLoopbackGateway({
    ...deps,
    authenticateExecutor: async (token) => ({
      context: owner,
      device: { ...paired, platform: 'ios', deviceId: token, deviceName: token },
    }),
  });
  t.after(() => gateway.close());
  const phone = async (token) => {
    const ws = await connect(gateway, { token, platform: 'ios', multiplex: true });
    assert.equal((await next(ws)).type, 'ready');
    return ws;
  };
  const a = await phone('A');
  const b = await phone('B');
  const [first, second] = await client.list();
  assert.deepEqual([first.name, second.name], ['A', 'B']);
  const action = client.invoke(first.id, { type: 'tap', x: 1, y: 2 });
  const screen = client.invoke(second.id, { type: 'capture' });
  const [fa, fb] = await Promise.all([next(a), next(b)]);
  assert.ok(fa.requestId);
  assert.equal(fa.requestId, fb.requestId);
  assert.deepEqual(fa.action, { type: 'tap', x: 1, y: 2 });
  assert.deepEqual(fb.action, { type: 'capture' });
  reply(b, fb.requestId, { ok: true, image: 'only B' });
  assert.deepEqual(await screen, { ok: true, image: 'only B' });
  reply(a, fa.requestId, { ok: true, performed: true });
  assert.deepEqual(await action, { ok: true, performed: true });
  const abandoned = assert.rejects(client.invoke(first.id, { type: 'key' }), /unknown/);
  const fresh = client.invoke(second.id, { type: 'capture' });
  const [left, right] = await Promise.all([next(a), next(b)]);
  assert.equal(left.requestId, right.requestId);
  a.terminate();
  await abandoned;
  reply(b, right.requestId, { ok: true, image: 'still B' });
  assert.equal((await fresh).image, 'still B');
  assert.deepEqual(await client.list(), [second]);
});

test('executors can retry a slow handshake but stop on rejected credentials', async (t) => {
  const { connect, deps, client } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(
    deps,
    'authenticate',
    async () => {
      t.mock.timers.tick(5000);
      return owner;
    },
    { times: 1 },
  );
  const closed = async (ws) => (await once(ws, 'close', { signal: AbortSignal.timeout(2000) }))[0];
  assert.notEqual(await closed(await connect()), 1008);
  assert.deepEqual(await client.list(), []);
  assert.equal((await next(await connect())).type, 'ready');
  assert.equal(await closed(await connect(undefined, { token: 'invalid' })), 1008);
});

test('loopback and Direct TLS share scoped routing, reject impersonation and stop on revocation', async (t) => {
  const { devices, deps, connect, client, options, lifetime } = await setup(t, async () => [
    { ...paired, online: true },
    { ...paired, deviceId: 'old', alias: 'Tablet', online: false },
    { ...paired, deviceId: 'password', grantSource: 'password' },
  ]);
  const dir = await mkdtemp(join(tmpdir(), 'hi-device-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { caPem, leafCertPem, leafKeyPem } = createLocalCaAndLeafCert();
  const tls = { certFile: join(dir, 'cert.pem'), keyFile: join(dir, 'key.pem') };
  await writeFile(tls.certFile, leafCertPem);
  await writeFile(tls.keyFile, leafKeyPem, { mode: 0o600 });
  const direct = await startGateway(
    { ...options, surface: 'direct_access', tls, allowedHosts: ['127.0.0.1'] },
    deps,
  );
  t.after(() => direct.close());
  const mac = await connect();
  assert.equal((await next(mac)).type, 'ready');
  const remote = { token: 'paired', platform: 'android' };
  for (const invalid of [auth, { ...remote, platform: 'ios' }, { ...remote, agentId: 'other' }]) {
    const rejected = await connect(direct, invalid, caPem);
    await once(rejected, 'close', { signal: AbortSignal.timeout(2000) });
  }
  const discover = () => client.list({ includePaired: true });
  const before = await discover();
  assert.deepEqual(
    before.map((d) => [d.name, d.connected, d.online]),
    [
      ['Mac', undefined, undefined],
      ['Phone', false, true],
      ['Tablet', false, false],
    ],
  );
  assert.notEqual(before[1].id, paired.deviceId);
  await assert.rejects(client.invoke(before[1].id, { type: 'inspect' }));
  const phone = await connect(direct, remote, caPem);
  assert.equal((await next(phone)).type, 'ready');
  const list = await client.list();
  assert.deepEqual(
    list.map((d) => d.name),
    ['Mac', 'Phone'],
  );
  const [localId, id] = list.map((d) => d.id);
  assert.deepEqual(
    (await discover()).map((d) => d.name),
    ['Mac', 'Phone', 'Tablet'],
  );
  const delegated = devices.client({ ...owner, delegationRef: 'd' }, auth.adapter, lifetime.signal);
  assert.deepEqual(await delegated.list({ includePaired: true }), []);
  const observer = devices.client(owner, auth.adapter, new AbortController().signal);
  const status = observer.invoke(id, { type: 'status' });
  const probe = await next(phone);
  const request = client.invoke(id, { type: 'inspect', runId: 'active' });
  const incoming = next(phone);
  response(phone, probe.id);
  await status;
  const frame = await incoming;
  assert.notEqual(id, paired.deviceId);
  for (const other of [
    devices.client(owner, 'unrelated', lifetime.signal),
    devices.client(
      { ...owner, scope: { ...owner.scope, agentId: 'other' } },
      auth.adapter,
      lifetime.signal,
    ),
    devices.client({ ...owner, delegationRef: 'd' }, auth.adapter, lifetime.signal),
  ]) {
    assert.deepEqual(await other.list(), []);
    await assert.rejects(other.invoke(id, {}));
  }
  assert.equal(frame.action.type, 'inspect');
  await assert.rejects(client.invoke(id, { type: 'duplicate', runId: 'other' }), /busy/);
  const result = { ok: true, data: 'x'.repeat(200000) };
  response(phone, frame.id, result);
  assert.deepEqual(await request, result);
  const refused = client.invoke(id, { type: 'inspect', runId: 'other' });
  response(phone, (await next(phone)).id, { ok: false });
  assert.deepEqual(await refused, { ok: false });
  const query = client.invoke(id, { type: 'apps' });
  response(phone, (await next(phone)).id);
  await query;
  lifetime.abort();
  const release = await next(phone);
  assert.deepEqual(release.action, { type: 'release', runId: 'active' });
  response(phone, release.id);
  const pending = observer.invoke(id, { type: 'change' });
  await next(phone);
  devices.revoke(owner.scope, paired.deviceId);
  await assert.rejects(pending, /unknown/);
  assert.deepEqual(
    (await observer.list()).map((d) => d.id),
    [localId],
  );
  await assert.rejects(observer.invoke(id, {}));
});

test('a command cancelled before dispatch does not claim a run for teardown', async (t) => {
  const { connect, client, lifetime } = await setup(t);
  const ws = await connect();
  await next(ws);
  const [{ id }] = await client.list();
  await assert.rejects(client.invoke(id, { type: 'open', runId: 'unsent' }, AbortSignal.abort()), {
    name: 'AbortError',
  });
  lifetime.abort();
  const release = await next(ws);
  assert.deepEqual(release.action, { type: 'release' });
  response(ws, release.id);
});

test('a late reply stays isolated and teardown releases the run before the next activation', async (t) => {
  const { connect, client, devices, lifetime, expire } = await setup(t);
  const ws = await connect();
  await next(ws);
  const [{ id }] = await client.list();
  const controller = new AbortController();
  const first = client.invoke(id, { type: 'open', runId: 'active' }, controller.signal);
  const frame = await next(ws);
  // The device completed the action, but its reply is still in flight.
  controller.abort();
  await assert.rejects(first, /unknown/);
  assert.equal((await next(ws)).cancel, frame.id);
  const second = client.invoke(id, { type: 'second' });
  const nextFrame = await next(ws);
  response(ws, frame.id, { ok: true, stale: true });
  response(ws, nextFrame.id);
  assert.deepEqual(await second, { ok: true });
  const cleanup = client.invoke(id, { type: 'release', runId: 'active' });
  lifetime.abort();
  await assert.rejects(cleanup, { name: 'AbortError' });
  const fresh = devices.client(owner, auth.adapter, new AbortController().signal);
  const third = fresh.invoke(id, { type: 'third' });
  const release = await next(ws);
  assert.deepEqual(release.action, { type: 'release', runId: 'active' });
  response(ws, release.id);
  const last = await next(ws);
  assert.equal(last.action.type, 'third');
  response(ws, last.id);
  assert.deepEqual(await third, { ok: true });
  const closed = once(ws, 'close');
  const replacement = await connect();
  await next(replacement);
  assert.equal((await closed)[0], 1008);
  await assert.rejects(fresh.invoke(id, {}));
  const [newDevice] = await fresh.list();
  assert.notEqual(newDevice.id, id);
  expire();
  await assert.rejects(fresh.invoke(newDevice.id, {}));
  assert.deepEqual(await fresh.list(), []);
});
