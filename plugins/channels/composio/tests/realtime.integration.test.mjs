import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { writePrivateTextFile } from '@hi-harness/fs';
import { channelPlugin } from '../dist/index.js';
import { readProject } from '../dist/project.js';
import { createRealtimeListener } from '../dist/realtime.js';
import { runtimeOptions } from '../dist/supervisor.js';
import {
  account,
  ack,
  channel,
  headers,
  item,
  json,
  serve,
  scheduler,
  trigger,
  until,
} from './realtime-fixture.mjs';

const context = {
  principalId: 'u',
  scope: { tenantId: 't', accountId: 'a', agentId: 'pa' },
  requestId: 'request',
  traceId: 'trace',
};
const project = { id: 'p', org: 'o', userKey: 'fixture' };
async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hh-realtime-'));
  const owner = createHash('sha256')
    .update(JSON.stringify(['t', 'a', 'u']))
    .digest('hex');
  const directory = join(root, 'channels', 'composio', owner);
  const projectFile = join(directory, 'project.json');
  await writePrivateTextFile(projectFile, JSON.stringify(project));
  await writePrivateTextFile(
    join(directory, 'accounts', 'test.json'),
    JSON.stringify({ project: 'p', account: 'ca' }),
  );
  const fixture = await serve();
  const { apiBaseUrl, wsOrigin } = fixture;
  const { tick, timers, nowMono, pending } = scheduler();
  const wall = Date.now();
  const env = { wall: 0, address: 'first' };
  const runtime = {
    apiBaseUrl,
    wsOrigin,
    timers,
    random: () => 0.5,
    networkInterfaces: () => ({ eth0: [{ address: env.address }] }),
    clock: { nowMono, nowWall: () => wall + nowMono() + env.wall },
    accountTimeoutMs: options.accountTimeoutMs ?? 2000,
    timeouts: { gracefulCloseMs: 100, ...options.timeouts },
  };
  const deployment = await channelPlugin.configure(
    {},
    { dataDirectory: root, [runtimeOptions]: runtime },
  );
  const controller = new AbortController();
  const statuses = [],
    events = [];
  const registration = deployment.bind(context, 'example', 'test');
  const adapter = await registration.plugin.create({
    signal: controller.signal,
    reportSyncStatus(status, kind) {
      assert.equal(kind, 'background');
      statuses.push(status);
    },
    async publish(event) {
      events.push(event);
      await options.publish?.(event);
    },
  });
  t.after(async () => {
    const stopping = adapter.stop();
    await stopping;
    await deployment.close();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  });
  const state = async () => (await adapter.settings()).listener;
  const wait = (value) => until(async () => (await state()) === value, value);
  const failure = (phase) =>
    until(() => statuses.some((s) => s.state === 'failed' && s.phase === phase), phase);
  return {
    adapter,
    fixture,
    controller,
    statuses,
    events,
    env,
    tick,
    pending,
    state,
    wait,
    failure,
    root,
    registration,
    directory,
    projectFile,
  };
}
const frames = (peer, name) => peer.frames.filter((frame) => frame.event === name).length;
const pings = (peer) => frames(peer, 'pusher:ping');
const emit = (peer, payload = trigger()) => peer.send('trigger_to_client', payload, channel);

for (const [path, partial, phase] of [
  ['credentials', false, 'credentials'],
  ['credentials', true, 'credentials'],
  ['auth', false, 'channel_auth'],
  ['auth', true, 'channel_auth'],
])
  test(
    path +
      ' deadline closes ' +
      (partial ? 'partial JSON' : 'stalled headers') +
      ' before the replacement',
    async (t) => {
      const { adapter, fixture, statuses, tick, wait, state, failure } = await setup(t, {
        timeouts: { credentialsTimeoutMs: 400, authTimeoutMs: 400 },
      });
      let stalled;
      fixture.handle = (entry) => {
        if (entry.path !== path) return false;
        stalled = entry.socket;
        if (partial) entry.response.write('{"partial":');
        return true;
      };
      await adapter.start();
      await until(() => stalled, 'stalled request');
      if (path === 'auth') {
        for (let i = 1; i <= 3; i++) {
          fixture.current.send('pusher:ping');
          fixture.current.send('pusher:pong');
          await until(() => frames(fixture.current, 'pusher:pong') === i);
        }
      }
      assert.equal(await state(), 'unavailable');
      await failure(phase);
      assert.equal(statuses[0].error, partial ? 'response_timeout' : 'timeout');
      await until(() => stalled.destroyed, 'HTTP socket released');
      assert.equal(fixture.count(path), 1);
      fixture.handle = undefined;
      tick(15000);
      await wait('waiting');
      assert.equal(statuses.at(-1).state, 'succeeded');
    },
  );
test('a stalled WebSocket upgrade cannot strand the next generation', async (t) => {
  const { adapter, fixture, tick, failure, wait } = await setup(t, {
    timeouts: { connectTimeoutMs: 250 },
  });
  fixture.stallUpgrade = true;
  await adapter.start();
  await failure('socket_connect');
  tick(101);
  await until(() => fixture.current.closed, 'upgrade closed');
  assert.equal(fixture.peers.filter((p) => !p.closed).length, 0);
  fixture.stallUpgrade = false;
  tick(14899);
  await wait('waiting');
});
test('only the exact acknowledgement confirms delivery and control frames cannot extend its deadline', async (t) => {
  const { adapter, fixture, state, statuses, events, tick, wait, failure } = await setup(t, {
    timeouts: { subscribeTimeoutMs: 500 },
  });
  fixture.ack = false;
  await adapter.start();
  await until(() => fixture.current?.frames.length);
  const peer = fixture.current;
  peer.send('pusher:subscription_succeeded', {}, channel);
  peer.send(ack, {}, 'other');
  emit(peer);
  for (let i = 1; i <= 3; i++) {
    peer.send('pusher:ping');
    peer.send('pusher:pong');
    await until(() => frames(peer, 'pusher:pong') === i);
    assert.equal(await state(), 'unavailable');
  }
  await failure('subscription_ack');
  assert.equal(statuses[0].error, 'timeout');
  assert.equal(events.length, 0);
  fixture.ack = true;
  tick(15000);
  await wait('waiting');
});
test('TCP loss revokes delivery, preserves the timestamp and requires fresh delivery on recovery', async (t) => {
  const { adapter, fixture, state, statuses, events, tick, wait, failure } = await setup(t);
  await adapter.start();
  await wait('waiting');
  assert.equal(adapter.account(), 'example account');
  const peer = fixture.current;
  emit(peer, trigger('one', 'other'));
  emit(peer, trigger('one', 'hh-test', 'other'));
  emit(peer, trigger('other'));
  peer.send('trigger_to_client', trigger(), 'wrong');
  emit(peer);
  await wait('receiving');
  const { lastReceivedAt } = await adapter.settings();
  assert.ok(lastReceivedAt);
  assert.equal(events.length, 1);
  peer.socket.destroy();
  await failure('socket_close');
  assert.equal(await state(), 'unavailable');
  tick(14999);
  assert.equal(fixture.peers.length, 1);
  tick(1);
  await wait('waiting');
  assert.equal((await adapter.settings()).lastReceivedAt, lastReceivedAt);
  const send = (index, chunk, final) =>
    fixture.current.send('chunked-trigger_to_client', { id: 'part', index, chunk, final }, channel);
  send(-1, 'bad', true);
  const payload = JSON.stringify(trigger());
  send(0, payload.slice(0, 10));
  send(1, payload.slice(10), true);
  await wait('receiving');
  assert.equal(events.length, 2);
  assert.deepEqual(
    statuses.map((s) => s.error),
    ['socket_closed', undefined, 'invalid_payload', undefined],
  );
  assert.equal(fixture.peers.length, 2);
});
for (const [code, reason, ms] of [
  [4004, 'pusher_quota_exceeded', 300000],
  [4100, 'pusher_over_capacity', 15000],
  [4200, 'pusher_reconnect', 15000],
])
  test('Pusher ' + code + ' enforces the policy floor and redacts provider details', async (t) => {
    const { adapter, fixture, statuses, env, tick, wait, failure } = await setup(t);
    await adapter.start();
    await wait('waiting');
    fixture.current.send('pusher:error', { code, message: 'PRIVATE' });
    await failure('socket_close');
    assert.equal(statuses[0].error, reason);
    assert.deepEqual(statuses[0].counts, { attempt: 1, retryInMs: ms });
    assert.ok(!JSON.stringify(statuses).includes('PRIVATE'));
    env.address = 'second';
    tick(ms - 1);
    await delay(30);
    assert.equal(fixture.count('credentials'), 1);
    tick(1);
    await wait('waiting');
    if (code === 4100 || code === 4200) {
      fixture.current.send('pusher:error', { code });
      await until(() => statuses.length === 3);
      const expected = code === 4200 ? 15000 : 33000;
      assert.deepEqual(statuses.at(-1).counts, { attempt: 2, retryInMs: expected });
      tick(expected);
      await wait('waiting');
      tick(60000);
      fixture.current.send('pusher:error', { code });
      await until(() => statuses.length === 5);
      assert.deepEqual(statuses.at(-1).counts, { attempt: 1, retryInMs: 15000 });
    }
  });
for (const [code, path, reason] of [
  [4009, 'pusher', 'pusher_unauthorized'],
  [401, 'credentials', 'unauthorized'],
  [403, 'auth', 'insufficient_scope'],
  [401, 'active', 'unauthorized'],
])
  test(path + ' ' + code + ' pauses until a refreshed project is validated', async (t) => {
    const { adapter, fixture, statuses, tick, state, wait, directory, projectFile } =
      await setup(t);
    fixture.handle = ({ path: name, response }) => {
      if (name !== path) return false;
      json(response, { message: 'SECRET' }, code);
      return true;
    };
    await adapter.start();
    if (code === 4009) {
      await wait('waiting');
      fixture.current.send('pusher:error', { code });
    }
    await until(() => statuses.length);
    assert.equal(statuses[0].error, reason);
    assert.deepEqual(await readProject(directory), project);
    assert.equal(await state(), 'unavailable');
    tick(600000);
    await delay(30);
    assert.equal(fixture.count('active'), 1);
    fixture.handle = undefined;
    fixture.key = 'updated';
    await writePrivateTextFile(projectFile, JSON.stringify({ ...project, userKey: fixture.key }));
    await adapter.refreshAccounts();
    await wait('waiting');
    assert.equal(statuses.at(-1).state, 'succeeded');
  });
for (const [status, part, code] of [
  [401, {}, 'unauthorized'],
  [403, {}, 'insufficient_scope'],
  [200, { id: 'another' }, 'unauthorized'],
  [200, { status: 'EXPIRED' }, 'unauthorized'],
  [200, { is_disabled: true }, 'unauthorized'],
  [200, { toolkit: { slug: 'other' } }, 'unauthorized'],
  [200, { toolkit: null }, 'unavailable'],
  [0, {}, 'unavailable'],
])
  test(
    'account validation maps ' + status + ' ' + JSON.stringify(part) + ' to ' + code,
    async (t) => {
      const { adapter, fixture, statuses, directory } = await setup(t, { accountTimeoutMs: 200 });
      fixture.handle = ({ response }) => {
        if (status) json(response, { ...account, ...part }, status);
        else response.write('{"id":');
        return true;
      };
      await assert.rejects(adapter.start(), { code });
      assert.equal(statuses[0].phase, 'account_lookup');
      assert.deepEqual(await readProject(directory), project);
      assert.equal(fixture.count('active'), 0);
    },
  );

test('a quiet channel remains confirmed through idle heartbeats and recovers after one lost pong', async (t) => {
  const { adapter, fixture, statuses, wait, state, tick, failure } = await setup(t, {
    timeouts: { maxActivityTimeoutMs: 80, pongTimeoutMs: 250 },
  });
  await adapter.start();
  await wait('waiting');
  await until(() => pings(fixture.current) >= 4, 'four heartbeats');
  assert.equal(fixture.peers.length, 1);
  assert.equal(await state(), 'waiting');
  assert.deepEqual(statuses, []);
  fixture.pong = false;
  await failure('heartbeat');
  assert.equal(statuses[0].error, 'heartbeat_timeout');
  await until(() => fixture.current.closed);
  assert.equal(fixture.closes, 1);
  fixture.pong = true;
  tick(15000);
  await wait('waiting');
  assert.equal(fixture.peers.length, 2);
});

test('resume and address changes probe once, and queued traffic cannot satisfy an explicit probe', async (t) => {
  const { adapter, fixture, env, tick, wait, failure, statuses, events } = await setup(t, {
    timeouts: { probeTimeoutMs: 350 },
  });
  await adapter.start();
  await wait('waiting');
  const peer = fixture.current;
  env.wall += 3 * 3600000;
  tick(15000);
  await until(() => pings(peer) === 1);
  await delay(400);
  assert.equal(fixture.current, peer);
  assert.deepEqual(statuses, []);
  fixture.pong = false;
  env.address = 'changed';
  tick(15000);
  await until(() => pings(peer) === 2);
  env.address = 'again';
  tick(15000);
  await delay(50);
  assert.equal(pings(peer), 2);
  peer.send('pusher:pong', '');
  await delay(400);
  assert.deepEqual(statuses, []);
  env.wall += 3 * 3600000;
  tick(15000);
  await until(() => pings(peer) === 3);
  emit(peer);
  await wait('receiving');
  assert.equal(events.length, 1);
  await failure('heartbeat');
  assert.equal(statuses[0].error, 'probe_timeout');
  fixture.pong = true;
  tick(15000);
  await wait('waiting');
  assert.equal(fixture.peers.length, 2);
});

test('network replacement waits for Worker exit when the peer ignores close', async (t) => {
  const { adapter, fixture, env, tick, wait, statuses } = await setup(t, {
    timeouts: { gracefulCloseMs: 1000 },
  });
  fixture.ack = false;
  fixture.ignoreClose = true;
  await adapter.start();
  await until(() => fixture.current?.frames.length);
  const previous = fixture.current;
  env.address = 'new';
  tick(15000);
  await until(() => fixture.closes === 1);
  fixture.ack = true;
  await delay(100);
  assert.equal(fixture.count('credentials'), 1);
  assert.equal(previous.closed, false);
  await wait('waiting');
  assert.ok(previous.closed);
  assert.equal(fixture.count('credentials'), 2);
  assert.deepEqual(statuses, []);
});
test('the cancellation alarm does not unlock the exit barrier and close synchronously revokes events', async (t) => {
  const fixture = await serve();
  t.after(() => fixture.close());
  fixture.ignoreClose = true;
  const { apiBaseUrl, wsOrigin } = fixture;
  let alarms = 0;
  const listener = createRealtimeListener(
    {
      generation: 7,
      apiBaseUrl,
      wsOrigin,
      headers,
      expectedProjectId: 'p',
      timeouts: { gracefulCloseMs: 300, cancelStuckMs: 60 },
    },
    { onTrigger: assert.fail, onFailure: assert.fail, onCancelStuck: () => alarms++ },
  );
  await listener.ready;
  const closed = listener.close('stop');
  assert.equal(listener.close('stop'), closed);
  emit(fixture.current);
  await until(() => alarms === 1);
  assert.equal(listener.state(), 'closing');
  assert.equal((await closed).forced, true);
  assert.equal(listener.state(), 'closed');
  await until(() => fixture.sockets.size === 0);
});
test('parent startup deadline handles a Worker that has not loaded its entry', async (t) => {
  const fixture = await serve();
  t.after(() => fixture.close());
  const { apiBaseUrl, wsOrigin } = fixture;
  const failures = [];
  const listener = createRealtimeListener(
    {
      generation: 3,
      apiBaseUrl,
      wsOrigin,
      headers,
      expectedProjectId: 'p',
      timeouts: { startupTimeoutMs: 1, gracefulCloseMs: 10 },
    },
    { onFailure: (value) => failures.push(value), onCancelStuck: assert.fail },
  );
  await assert.rejects(listener.ready, /worker_error/);
  await listener.closed;
  assert.equal(failures.length, 1);
  assert.equal(listener.state(), 'closed');
});
test(
  'a stalled loopback HTTP CONNECT is released when the Worker terminates',
  {
    skip:
      !process.allowedNodeEnvironmentFlags.has('--use-env-proxy') &&
      'NODE_USE_ENV_PROXY requires Node.js --use-env-proxy support',
  },
  async () => {
    const script = fileURLToPath(new URL('./realtime-proxy.mjs', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [script], {
      timeout: 15000,
      env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
    });
    assert.match(stdout, /connected: true/);
    assert.match(stdout, /sockets: 0/);
  },
);

test('a stalled direct TCP connection is released when the Worker terminates', async (t) => {
  const sockets = new Set();
  let accepted = false;
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', () => {
      accepted = true;
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const listener = createRealtimeListener(
    {
      generation: 9,
      expectedProjectId: 'p',
      apiBaseUrl: 'http://127.0.0.1:' + server.address().port,
      headers,
      timeouts: { gracefulCloseMs: 100, credentialsTimeoutMs: 10_000 },
    },
    { onFailure: assert.fail, onCancelStuck: assert.fail },
  );
  const rejected = assert.rejects(listener.ready, /closed/);
  await until(() => accepted, 'direct TCP request');
  await listener.close('stop');
  await rejected;
  await until(() => sockets.size === 0, 'direct TCP socket close');
});

for (const [path, status] of [
  ['auth', 503],
  ['credentials', 429],
])
  test(
    path + ' honors Retry-After across wall clock jumps, network changes and preflight',
    async (t) => {
      const { adapter, fixture, env, tick, wait, statuses } = await setup(t);
      fixture.handle = ({ path: name, response }) => {
        if (name !== path) return false;
        json(response, {}, status, { 'Retry-After': '180' });
        return true;
      };
      await adapter.start();
      await until(() => statuses.length);
      assert.equal(statuses[0].counts.retryInMs, 180000);
      fixture.handle = undefined;
      env.wall += 10800000;
      env.address = 'other';
      tick(15000);
      await assert.rejects(adapter.configure({ action: 'unsubscribe', id: 'one' }), {
        code: 'unavailable',
      });
      tick(164999);
      await delay(30);
      assert.equal(fixture.count('active'), 1);
      tick(1);
      await wait('waiting');
    },
  );
test('environment wake shortens transient exponential backoff only after the local floor', async (t) => {
  const { adapter, fixture, env, tick, wait, pending } = await setup(t);
  fixture.handle = ({ path, response }) => {
    if (path !== 'active') return false;
    json(response, {}, 500);
    return true;
  };
  await adapter.start();
  await until(() => fixture.count('active') === 1 && pending() === 1);
  tick(15000);
  await until(() => fixture.count('active') === 2 && pending() === 1);
  fixture.handle = undefined;
  env.address = 'new';
  tick(14999);
  assert.equal(fixture.count('active'), 2);
  tick(1);
  await wait('waiting');
});
test('unsubscribe revokes immediately, supersedes stale discovery and preserves a healthy shared channel', async (t) => {
  const { adapter, fixture, events, wait, state } = await setup(t);
  fixture.items = [item(), item('two')];
  await adapter.start();
  await wait('waiting');
  const peer = fixture.current;
  let stale;
  fixture.handle = ({ path, response }) => {
    if (path === 'active' && !stale) {
      stale = response;
      response.write('{"items":');
      return true;
    }
    return false;
  };
  await adapter.refreshAccounts();
  await until(() => stale);
  await adapter.configure({ action: 'unsubscribe', id: 'one' });
  stale.end(JSON.stringify([item(), item('two')]) + '}');
  emit(peer);
  emit(peer, trigger('two'));
  await wait('receiving');
  assert.equal(events.length, 1);
  assert.equal(events[0].client.detail.subscription, 'two');
  assert.equal(fixture.peers.length, 1);
  assert.deepEqual(
    (await adapter.settings()).subscriptions.map((s) => s.id),
    ['two'],
  );
  await adapter.configure({ action: 'unsubscribe', id: 'two' });
  assert.equal(await state(), 'idle');
  await until(() => peer.closed);
  assert.equal(fixture.peers.length, 1);
});
test('publish failures are deduplicated without rebuilding the socket, and a successful write recovers', async (t) => {
  let reject = true;
  const { adapter, fixture, wait, state, statuses, events } = await setup(t, {
    publish() {
      if (reject) throw Error('PRIVATE');
    },
  });
  await adapter.start();
  await wait('waiting');
  emit(fixture.current);
  emit(fixture.current);
  await until(() => events.length === 2);
  assert.equal(await state(), 'waiting');
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].phase, 'publish');
  assert.equal(statuses[0].error, 'publish_failed');
  assert.ok(!JSON.stringify(statuses).includes('PRIVATE'));
  reject = false;
  emit(fixture.current);
  await wait('receiving');
  assert.equal(statuses.at(-1).state, 'succeeded');
  assert.equal(fixture.peers.length, 1);
});
test('a late write from a dropped generation cannot mark a replacement as receiving', async (t) => {
  const write = Promise.withResolvers();
  const { adapter, fixture, wait, events, tick, failure } = await setup(t, {
    publish: () => write.promise,
  });
  await adapter.start();
  await wait('waiting');
  emit(fixture.current);
  await until(() => events.length);
  fixture.current.socket.destroy();
  await failure('socket_close');
  tick(15000);
  await wait('waiting');
  write.resolve();
  await delay(20);
  const settings = await adapter.settings();
  assert.equal(settings.listener, 'waiting');
  assert.equal(settings.lastReceivedAt, undefined);
});
test('host abort, concurrent preflight and stop drain an accepted publish without post-stop mutation', async (t) => {
  const write = Promise.withResolvers();
  const { adapter, controller, fixture, wait, state, events, statuses } = await setup(t, {
    publish: () => write.promise,
  });
  await adapter.start();
  await wait('waiting');
  emit(fixture.current);
  await until(() => events.length);
  fixture.handle = ({ response }) => {
    response.write('{"items":');
    return true;
  };
  const preflight = assert.rejects(adapter.configure({ action: 'unsubscribe', id: 'one' }));
  await until(() => fixture.count('active') === 2);
  controller.abort();
  assert.equal(await state(), 'idle');
  let done = false;
  const stopping = adapter.stop().then(() => {
    done = true;
  });
  await preflight;
  await until(() => fixture.current.closed);
  assert.equal(done, false);
  write.resolve();
  await stopping;
  const settings = await adapter.settings();
  assert.equal(settings.listener, 'idle');
  assert.equal(settings.lastReceivedAt, undefined);
  assert.deepEqual(statuses, []);
});

test('channel-host SQLite persists one failure per five minutes, one recovery and no normal tick writes', async (t) => {
  const { createChannelHost } = await import('../../../../packages/channel-host/dist/index.js');
  const { openSqliteStorage } = await import('../../../storage/sqlite/dist/index.js');
  const { registration, root, fixture, tick, env, pending } = await setup(t);
  const storage = await openSqliteStorage({ dataRoot: root });
  const reports = [];
  const plugin = {
    ...registration.plugin,
    create(api) {
      return registration.plugin.create({
        ...api,
        reportSyncStatus(status, kind) {
          reports.push(status.state);
          api.reportSyncStatus(status, kind);
        },
      });
    },
  };
  const host = createChannelHost({ storage, channels: [{ ...registration, plugin }] });
  const record = () =>
    storage.transaction(context, (tx) =>
      tx.get('channel_sync_background', JSON.stringify(['u', 'test'])),
    );
  try {
    fixture.handle = ({ path, response }) => {
      if (path !== 'active') return false;
      json(response, { error: 'fixture' }, 500);
      return true;
    };
    await host.connect(context, 'test');
    await until(async () => !!(await record()), 'first SQLite write');
    const first = await record();
    assert.equal(first.value.lastFailure.phase, 'active_refresh');
    assert.equal(first.value.lastFailure.error, 'unavailable');
    tick(15000);
    await until(() => fixture.count('active') === 2);
    await until(() => pending() === 1, 'second retry scheduled');
    tick(284999);
    await until(() => fixture.count('active') === 3);
    await until(() => pending() === 1, 'third retry scheduled');
    assert.equal((await record()).revision, first.revision);
    assert.deepEqual(reports, ['failed']);
    tick(1);
    await host.connect(context, 'test');
    await until(async () => (await record()).revision === first.revision + 1, 'second failure');
    fixture.handle = undefined;
    await host.connect(context, 'test');
    await until(async () => (await record()).revision === first.revision + 2, 'recovery');
    assert.deepEqual(reports, ['failed', 'failed', 'succeeded']);
    env.address = 'changed';
    tick(15000);
    await until(() => pings(fixture.current) > 0, 'network probe after recovery');
    tick(120000);
    await delay(60);
    assert.equal((await record()).revision, first.revision + 2);
  } finally {
    await host.close();
    await storage.close();
  }
});

test('a relocated dist loads the Worker and treats missing, throwing or prematurely exiting entries as failures', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'hh-worker-'));
  const fixture = await serve();
  t.after(async () => {
    await fixture.close();
    await rm(folder, { recursive: true, force: true });
  });
  await writeFile(join(folder, 'package.json'), JSON.stringify({ type: 'module' }));
  for (const name of ['retry.js', 'realtime.js', 'realtime-protocol.js', 'realtime-worker.js'])
    await copyFile(new URL('../dist/' + name, import.meta.url), join(folder, name));
  const { createRealtimeListener: create } = await import(
    pathToFileURL(join(folder, 'realtime.js')).href
  );
  const { apiBaseUrl, wsOrigin } = fixture;
  const failures = [];
  const open = () =>
    create(
      { generation: 1, expectedProjectId: 'p', headers, apiBaseUrl, wsOrigin },
      { onFailure: (failure) => failures.push(failure), onCancelStuck: assert.fail },
    );
  const healthy = open();
  await healthy.ready;
  assert.equal(healthy.state(), 'subscribed');
  await healthy.close('stop');
  const entry = join(folder, 'realtime-worker.js');
  await rm(entry);
  for (const source of [null, "throw new Error('private')", 'process.exit(0)']) {
    if (source) await writeFile(entry, source);
    const listener = open();
    await assert.rejects(listener.ready, /worker_error/);
    const result = await listener.closed;
    assert.deepEqual(result.failure, {
      phase: 'lifecycle',
      reason: 'worker_error',
      policy: 'transient',
    });
  }
  assert.equal(failures.length, 3);
});

test('invalid credential hosts and project mismatch never reach the WebSocket', async (t) => {
  const { adapter, fixture, statuses, tick } = await setup(t);
  for (const [index, changes] of [
    { pusher_cluster: 'https://other.invalid' },
    { project_id: 'wrong' },
    { pusher_key: 'key?redirect' },
  ].entries()) {
    fixture.handle = ({ path, response }) => {
      if (path !== 'credentials') return false;
      json(response, { project_id: 'p', pusher_key: 'key', pusher_cluster: 'us2', ...changes });
      return true;
    };
    if (index === 0) await adapter.start();
    else await adapter.refreshAccounts();
    await until(() => fixture.count('credentials') === index + 1);
    await delay(40);
    tick(300000);
    await delay(30);
    assert.equal(fixture.count('credentials'), index + 1);
    assert.equal(fixture.peers.length, 0);
  }
  assert.equal(statuses[0].error, 'invalid_payload');
});

test('an unsubscribe during retry cancels recovery when the final subscription is removed', async (t) => {
  const { adapter, fixture, wait, tick, failure } = await setup(t);
  await adapter.start();
  await wait('waiting');
  fixture.current.socket.destroy();
  await failure('socket_close');
  await adapter.configure({ action: 'unsubscribe', id: 'one' });
  await wait('idle');
  tick(300000);
  await delay(30);
  assert.equal(fixture.peers.length, 1);
  assert.equal(fixture.count('active'), 2);
});
