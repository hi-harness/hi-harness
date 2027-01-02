import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPusherUrl,
  channelFor,
  ChunkAssembler,
  classifyPusherError,
  isSubscriptionAck,
  parseConnectionEstablished,
  parsePusherFrame,
} from '../dist/realtime-protocol.js';
import { computeBackoffMs, parseRetryAfterMs } from '../dist/retry.js';
import { createEnvironmentMonitor, createRealtimeListener } from '../dist/realtime.js';
import { ack, channel } from './realtime-fixture.mjs';

test('Pusher URL, connection and subscription acknowledgement are strictly validated', () => {
  assert.equal(
    buildPusherUrl('us2', 'A_b.c-1'),
    'wss://ws-us2.pusher.com/app/A_b.c-1?protocol=7&client=hi-harness-composio&version=0.1.0&flash=false',
  );
  for (const bad of ['', 'https://example.org', '?x', 'a/b', 'a b', '..']) {
    assert.throws(() => buildPusherUrl(bad, 'a'));
    assert.throws(() => buildPusherUrl('us2', bad));
    assert.throws(() => channelFor(bad));
  }
  assert.equal(channelFor('p'), channel);
  for (const raw of ['bad', 'null', '{}', '{"event":1}', '{"event":"e","channel":3}'])
    assert.equal(parsePusherFrame(raw), null);
  for (const data of [{ socket_id: '1' }, JSON.stringify({ socket_id: '1' })]) {
    const frame = parsePusherFrame(JSON.stringify({ event: ack, data, channel }));
    assert.equal(isSubscriptionAck(frame, channel), true);
    assert.equal(isSubscriptionAck(frame, 'other'), false);
    assert.equal(
      isSubscriptionAck({ ...frame, event: 'pusher:subscription_succeeded' }, channel),
      false,
    );
    assert.deepEqual(parseConnectionEstablished(frame.data), {
      socketId: '1',
      activityTimeoutMs: 120000,
    });
  }
  assert.deepEqual(parsePusherFrame(JSON.stringify({ event: 'pusher:pong', data: '' })), {
    event: 'pusher:pong',
    channel: undefined,
    data: '',
  });
  assert.equal(
    isSubscriptionAck(parsePusherFrame(JSON.stringify({ event: ack, channel, data: '' })), channel),
    true,
  );
  assert.equal(parseConnectionEstablished({ socket_id: '' }), null);
  assert.equal(
    parseConnectionEstablished({ socket_id: 's', activity_timeout: -2 }).activityTimeoutMs,
    120000,
  );
  assert.equal(
    parseConnectionEstablished({ socket_id: 's', activity_timeout: 2 }).activityTimeoutMs,
    2000,
  );
});
test('Pusher errors become bounded reasons without provider text', () => {
  for (const [code, reason, policy] of [
    [4004, 'quota_exceeded', 'quota'],
    [4001, 'unauthorized', 'permanent'],
    [4009, 'unauthorized', 'permanent'],
    [4099, 'protocol_error', 'permanent'],
    [4100, 'over_capacity', 'transient'],
    [4200, 'reconnect', 'reconnect'],
    [4300, 'error', 'transient'],
    ['4009', 'error', 'transient'],
  ])
    assert.deepEqual(classifyPusherError({ code, message: 'sensitive' }), {
      reason: 'pusher_' + reason,
      policy,
    });
});
test('chunks allow reordered and equal parts, reject conflicts, gaps and invalid JSON', () => {
  const chunks = new ChunkAssembler();
  const add = (index, chunk, final = false) => chunks.add({ id: '__proto__', index, chunk, final });
  add(1, '1');
  add(1, '1');
  add(0, '[');
  assert.deepEqual(add(2, ']', true), [1]);
  // Out-of-order final chunk arriving before earlier chunks.
  assert.equal(add(1, ']', true), undefined);
  assert.deepEqual(add(0, '[2', false), [2]);
  // Conflicting or out-of-range chunks after final index are rejected.
  assert.equal(add(1, 'x', true), undefined);
  assert.throws(() => add(2, 'y', false));
  assert.equal(add(1, 'x', true), undefined);
  assert.throws(() => add(0, 'y', true));
  add(0, 'a');
  assert.throws(() => add(0, 'b'));
  for (const index of [-1, 0.5, 512, NaN]) assert.throws(() => add(index, 'x'));
  assert.throws(() => add(0, 'bad', true));
  assert.throws(() => add(0, 'é'.repeat(1024 * 1024 + 1)));
  for (let i = 0; i < 512; i++) add(i, ' ');
  assert.throws(() => add(512, ' '));
});
test('chunk memory, concurrency, TTL and generation cleanup are bounded', () => {
  let now = 0;
  const chunks = new ChunkAssembler(() => now);
  const add = (id, chunk = 'x') => chunks.add({ id: String(id), index: 0, chunk });
  for (let i = 0; i < 32; i++) add(i);
  now = 59999;
  assert.throws(() => add(33));
  now++;
  add(33);
  chunks.clear();
  for (let i = 0; i < 4; i++) add(i, 'x'.repeat(2 * 1024 * 1024));
  assert.throws(() => add(5));
  chunks.clear();
  add(5);
});
test('Retry-After uses server time, accepts only canonical dates or integer seconds, and outranks local caps', () => {
  const now = Date.UTC(2026, 0, 1);
  const date = new Date(now).toUTCString();
  const future = new Date(now + 42000).toUTCString();
  const parse = (value, status = 429, server = date, wall = now + 86400000) =>
    parseRetryAfterMs(status, new Headers({ date: server, 'retry-after': value }), wall);
  assert.equal(parse(future, 503), 42000);
  assert.equal(parse(future, 429, 'invalid', now + 2000), 40000);
  assert.equal(parse('0005'), 5000);
  assert.equal(parse('60', 500), undefined);
  for (const value of [
    '0',
    '-1',
    '+1',
    '0.1',
    '9'.repeat(400),
    'bad',
    date,
    future.replace('GMT', 'UTC'),
    new Date(now - 1000).toUTCString(),
  ])
    assert.equal(parse(value), undefined);
  assert.equal(computeBackoffMs(1, 0, assert.fail), 15000);
  assert.equal(
    computeBackoffMs(2, 0, () => 0.5),
    33000,
  );
  assert.equal(
    computeBackoffMs(3, 0, () => 1),
    72000,
  );
  assert.equal(
    computeBackoffMs(20, 0, () => 1),
    120000,
  );
  assert.equal(computeBackoffMs(2, 2592000000), 2592000000);
});
test('the shared monitor ignores interface order, local addresses and transient enumeration errors', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let mono = 0,
    wall = 0,
    reads = 0,
    addresses = ['a', 'b'];
  const monitor = createEnvironmentMonitor({
    clock: { nowMono: () => mono, nowWall: () => wall },
    networkInterfaces() {
      reads++;
      if (!addresses) throw Error('unavailable');
      return { eth0: addresses.map((address) => ({ address, internal: address === 'local' })) };
    },
  });
  const events = [];
  const first = monitor.subscribe((event) => events.push(event));
  const second = monitor.subscribe(() => {});
  const tick = (delta = 15000) => {
    mono += delta;
    wall += delta;
    t.mock.timers.tick(15000);
  };
  addresses = ['b', 'a', 'FE80::1', 'local'];
  tick();
  addresses = null;
  tick();
  addresses = ['a', 'b'];
  tick();
  addresses = ['c'];
  tick();
  wall += 10800000;
  tick();
  tick(31000);
  assert.deepEqual(events, [undefined, undefined, undefined, 'network_change', 'resume', 'resume']);
  first();
  tick();
  second();
  tick();
  assert.equal(reads, 8);
});
test('a synchronous Worker construction error rejects readiness and releases the exit barrier once', async () => {
  const failures = [];
  const handle = createRealtimeListener(
    { generation: 1, uncloneable: () => {} },
    { onFailure: (error) => failures.push(error) },
  );
  await assert.rejects(handle.ready, /worker_error/);
  const closed = await handle.closed;
  assert.equal(handle.state(), 'closed');
  assert.equal(closed.failure.reason, 'worker_error');
  assert.equal(failures.length, 1);
  assert.equal(handle.close('stop'), handle.closed);
});
