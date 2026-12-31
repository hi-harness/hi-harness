import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDeviceExecutors } from '@hi-harness/gateway';
import { createExecutorReceiver } from '@hi-harness/secure-transport';
import { WebSocket } from 'ws';
import { createDirectAccessManager } from '../dist/bootstrap/direct-access.js';

async function connect(t, onRequest) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-direct-executor-'));
  const context = {
    principalId: 'owner',
    scope: { tenantId: 'tenant', accountId: 'owner', agentId: 'main' },
  };
  const devices = createDeviceExecutors();
  const manager = await createDirectAccessManager({
    dataRoot,
    initialConfig: { enabled: true, host: '127.0.0.1', port: 0 },
    heartbeatMs: 250,
    createDirectGatewayDependencies: () => ({
      status: { execution: 'external' },
      deviceExecutors: devices,
      authenticate: async () => context,
      authenticateExecutor: async (token) => {
        assert.equal(token, 'paired');
        return {
          context,
          device: { deviceId: 'phone', platform: 'ios', grantSource: 'pairing' },
        };
      },
    }),
  });
  t.after(async () => {
    await manager.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  await manager.startIfEnabled();
  const { listenAddress } = await manager.status();
  const ca = await readFile(join(dataRoot, 'auth', 'direct-access', 'tls-root.crt'));
  const ws = new WebSocket(listenAddress.replace('https:', 'wss:') + '/v1/devices/executor', {
    ca,
    autoPong: false,
  });
  const pong = () => ws.pong();
  ws.on('ping', pong);
  const ready = Promise.withResolvers();
  const receiver = createExecutorReceiver(
    { onRequest, onReady: ready.resolve, onClose: () => ws.terminate() },
    (frame) => ws.send(JSON.stringify(frame)),
  );
  ws.on('message', (data) => receiver.message(JSON.parse(data.toString())));
  ws.once('close', receiver.close);
  await once(ws, 'open');
  ws.send(
    JSON.stringify({
      type: 'auth',
      version: 1,
      agentId: 'main',
      token: 'paired',
      adapter: 'hi-cua',
      platform: 'ios',
      name: 'Test phone',
      multiplex: true,
    }),
  );
  await ready.promise;
  const client = devices.client(context, 'hi-cua', new AbortController().signal);
  const [{ id }] = await client.list();
  return { ws, pong, client, invoke: (type) => client.invoke(id, { type }) };
}

test(
  'Direct TLS executor stays registered across pongs and drops pending RPCs on a missed pong',
  { timeout: 10000 },
  async (t) => {
    const started = Promise.withResolvers();
    const { ws, pong, client, invoke } = await connect(t, ({ type }, signal) => {
      if (type === 'status') return Promise.resolve({ ok: true });
      started.resolve();
      return once(signal, 'abort').then(() => ({ ok: false }));
    });
    await once(ws, 'ping');
    await once(ws, 'ping');
    assert.deepEqual(await invoke('status'), { ok: true });
    const rejected = assert.rejects(invoke('hardware_status'), /outcome unknown/);
    await started.promise;
    ws.off('ping', pong);
    const closed = once(ws, 'close');
    await once(ws, 'ping');
    assert.equal((await closed)[0], 1006);
    await rejected;
    assert.deepEqual(await client.list(), []);
  },
);

test(
  'interrupts reach the executor with two polls and all eight wire slots occupied',
  { timeout: 10000 },
  async (t) => {
    let full;
    const held = [];
    const { invoke } = await connect(t, ({ type }, signal) => {
      if (!['status', 'hardware_status', 'signaling'].includes(type))
        return Promise.resolve({ ok: true, type });
      const call = Promise.withResolvers();
      held.push({ ...call, signal, type });
      if (held.length === 8) full.resolve();
      return call.promise;
    });
    for (const [queries, interrupts] of [
      [
        ['status', 'status'],
        ['estop', 'takeover'],
      ],
      [
        ['hardware_status', 'status'],
        ['pause', 'stop'],
      ],
      [
        ['hardware_status', 'hardware_status'],
        ['release', 'estop'],
      ],
    ]) {
      full = Promise.withResolvers();
      held.length = 0;
      const others = Array.from({ length: 6 }, () => invoke('signaling'));
      await assert.rejects(invoke('voice'), /device_busy/);
      const polls = queries.map(invoke);
      await full.promise;
      const results = await Promise.all(interrupts.map(invoke));
      assert.deepEqual(
        results,
        interrupts.map((type) => ({ ok: true, type })),
      );
      for (const poll of polls) assert.deepEqual(await poll, { ok: false, error: 'cancelled' });
      for (const call of held) {
        assert.equal(call.signal.aborted, call.type !== 'signaling');
        call.resolve({ ok: true });
      }
      for (const other of others) assert.deepEqual(await other, { ok: true });
    }
  },
);

test(
  'takeover interrupts a full serialized iOS input queue without dispatching its tail',
  { timeout: 10000 },
  async (t) => {
    const started = Promise.withResolvers();
    const input = Promise.withResolvers();
    const received = [];
    const { invoke } = await connect(t, async ({ type }) => {
      received.push(type);
      if (type === 'tap') {
        started.resolve();
        return input.promise;
      }
      return { ok: true };
    });
    const queued = Promise.all(Array.from({ length: 8 }, () => invoke('tap')));
    await started.promise;
    assert.deepEqual(await invoke('takeover'), { ok: true });
    for (const result of await queued) assert.deepEqual(result, { ok: false, error: 'cancelled' });
    input.resolve({ ok: true });
    assert.deepEqual(await invoke('status'), { ok: true });
    assert.deepEqual(received, ['tap', 'takeover', 'status']);
  },
);
