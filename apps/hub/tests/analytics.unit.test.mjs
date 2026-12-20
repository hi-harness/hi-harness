import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { createAnalytics } from '../dist/analytics.js';
import { startHubRelayServer } from '../dist/index.js';

const a = 'a'.repeat(24),
  b = 'b'.repeat(24),
  shared = 'c'.repeat(24),
  other = 'd'.repeat(24);
const hour = 3600000;
const day = 24 * hour;
const start = Date.UTC(2026, 1, 10, 17, 30);

async function fixture(t, close) {
  const dataDir = await mkdtemp(join(tmpdir(), 'relay-test-'));
  t.after(async () => {
    try {
      await close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
  return dataDir;
}

test('two live hosts share a device without sharing totals, events or credentials', async (t) => {
  let relay;
  const dataDir = await fixture(t, () => relay?.close());
  const options = { host: '127.0.0.1', port: 0, dataDir };
  relay = await startHubRelayServer(options);
  const get = async (path, token = relay.adminToken) =>
    fetch(relay.url + '/api/' + path, { headers: { authorization: 'Bearer ' + token } });
  const query = async (type, params) =>
    (await get('analytics/' + type + '?' + new URLSearchParams(params))).json();
  assert.equal((await fetch(relay.adminUrl + '/analysis')).status, 200);
  for (const type of ['hourly', 'recent', 'summary']) {
    const path = 'analytics/' + type + '?hostId=';
    assert.equal((await get(path + a, relay.hostToken)).status, 401);
    for (const bad of ['', 'invalid', a + '&hostId=' + b, a + '&deviceId=bad'])
      assert.equal((await get(path + bad)).status, 400);
  }
  assert.equal((await get('stats?view=summary', relay.hostToken)).status, 401);
  for (const hostId of [a, b]) {
    const host = new WebSocket(
      relay.url.replace('http:', 'ws:') + '/v1/relay/host?hostId=' + hostId,
      { headers: { authorization: 'Bearer ' + relay.hostToken } },
    );
    await once(host, 'open');
    host.on('message', (raw) => {
      const { reqId } = JSON.parse(raw);
      host.send(
        JSON.stringify({
          kind: 'rpc_res',
          status: 200,
          reqId,
          envelope: { ciphertext: 'response' },
        }),
      );
    });
  }
  let expectedBytes = 0;
  for (const [targetHostId, deviceId] of [
    [a, shared],
    [a, other],
    [a, undefined],
    [b, shared],
    [b, shared],
  ]) {
    const body = JSON.stringify({ targetHostId, deviceId, envelope: { ciphertext: 'synthetic' } });
    const res = await fetch(relay.url + '/v1/relay/rpc', { method: 'POST', body });
    assert.equal(res.status, 200);
    if (targetHostId === a)
      expectedBytes += Buffer.byteLength(body) + Buffer.byteLength(await res.text());
  }
  const live = await (await get('stats?view=summary')).json();
  assert.deepEqual(live.summary, relay.stats().summary);
  assert.ok(!('hosts' in live || 'devices' in live));
  const check = async () => {
    const totals = async (params) => (await query('hourly', params)).totals;
    assert.deepEqual(await totals({ hostId: a }), {
      rpcCount: 3,
      streamOpens: 0,
      bytesRelayed: expectedBytes,
      uniqueDevices: 2,
      uniqueHosts: 1,
    });
    assert.equal((await totals({ hostId: b })).rpcCount, 2);
    assert.equal((await totals({ deviceId: shared })).rpcCount, 3);
    assert.equal((await totals({ deviceId: shared })).uniqueHosts, 2);
    assert.equal((await totals({ hostId: b, deviceId: other })).rpcCount, 0);
    const pair = { hostId: a, deviceId: shared };
    assert.equal((await totals(pair)).rpcCount, 1);
    assert.deepEqual(
      (await query('recent', pair)).events.map((e) => e.hostId),
      [a],
    );
    assert.equal((await query('summary', { deviceId: shared })).activeHostsToday, 2);
    assert.equal((await query('summary', { hostId: b })).todayActiveDevices, 1);
    assert.equal((await query('summary', { hostId: b, deviceId: other })).active7dDevices, 0);
  };
  await check();
  await relay.close();
  for (const file of ['hourly-analytics.json', 'recent-events.json']) {
    const saved = await readFile(join(dataDir, file), 'utf8');
    for (const privateValue of [
      relay.adminToken,
      relay.hostToken,
      'synthetic',
      'response',
      '127.0.0.1',
      'ciphertext',
    ])
      assert.ok(!saved.includes(privateValue));
  }
  relay = await startHubRelayServer(options);
  assert.equal(relay.stats().summary.onlineHosts, 0);
  await check();
});

test('the viewer time zone sets the activity and retention calendar without moving UTC buckets', async (t) => {
  let time = Date.parse('2026-01-31T15:30:00Z');
  const seenDevices = new Map([[shared, { firstSeenAt: time, lastSeenAt: time }]]);
  const stats = await createAnalytics({ seenDevices, now: () => time });
  t.after(() => stats.close());
  const query = (params) => stats.query('summary', new URLSearchParams(params));
  const local = { timeZone: 'Asia/Shanghai' };
  stats.record('rpc', a, shared, 5);
  stats.record('rpc', b, other, 4);
  time += hour;
  stats.record('rpc', a, shared, 7);
  const shanghai = query(local);
  assert.equal(shanghai.heatmap.at(-1).day, '2026-02-01');
  assert.equal(shanghai.heatmap.at(-1).hours[0].bytesRelayed, 7);
  assert.equal(shanghai.heatmap.at(-2).hours[23].bytesRelayed, 9);
  assert.equal(shanghai.todayActiveDevices, 1);
  assert.equal(shanghai.activeHostsToday, 1);
  assert.equal(shanghai.active7dDevices, 2);
  assert.equal(shanghai.d1Retention, 1);
  assert.equal(query({ ...local, hostId: a, deviceId: shared }).d1Retention, 1);
  assert.equal(query({}).todayActiveDevices, 2);
  assert.equal(query({}).d1Retention, null);
  assert.deepEqual(query({}), query({ timeZone: 'UTC' }));
  time += 6 * day;
  stats.record('rpc', a, shared, 1);
  assert.equal(query(local).d7Retention, 1);
  assert.equal(query(local).active7dDevices, 1);
  assert.equal(query({}).d7Retention, null);
  assert.equal(query({ timeZone: 'No/SuchZone' }).error, 'invalid_time_zone');
  assert.equal(query('timeZone=UTC&timeZone=Asia/Shanghai').error, 'invalid_time_zone');
});

test('local heatmaps skip spring gaps and combine fall repeats without counting a device twice', async (t) => {
  let time = Date.parse('2026-03-08T06:30:00Z');
  const stats = await createAnalytics({ seenDevices: new Map(), now: () => time });
  t.after(() => stats.close());
  const summary = () =>
    stats.query('summary', new URLSearchParams({ timeZone: 'America/New_York', hostId: a }));
  stats.record('rpc', a, shared, 1);
  time += hour;
  stats.record('rpc', a, shared, 2);
  const spring = summary().heatmap.at(-1).hours;
  assert.deepEqual(
    spring.slice(1, 4).map((h) => h.bytesRelayed),
    [1, 0, 2],
  );
  time = Date.parse('2026-11-01T05:30:00Z');
  stats.record('rpc', a, shared, 4);
  time += hour;
  stats.record('rpc', a, shared, 8);
  stats.record('stream_open', a, other, 16);
  const fall = summary().heatmap.at(-1).hours;
  assert.equal(fall.length, 24);
  assert.deepEqual(fall[1], {
    hour: 1,
    bytesRelayed: 28,
    activeDevices: 2,
    rpcCount: 2,
    streamOpens: 1,
    incomplete: false,
  });
  time = Date.parse('2026-11-02T04:30:00Z');
  assert.equal(summary().heatmap.at(-1).day, '2026-11-01');
  stats.record('rpc', a, other, 32);
  assert.equal(summary().heatmap.at(-1).hours[23].bytesRelayed, 32);
});

test('whole UTC hours deduplicate across buckets and host retention follows the same host', async (t) => {
  let stats;
  const dataDir = await fixture(t, () => stats?.close());
  let time = start;
  const options = { dataDir, now: () => time, logHours: 1 };
  stats = await createAnalytics({ ...options, seenDevices: new Map() });
  stats.record('rpc', a, shared, 1);
  time += day;
  stats.record('rpc', b, shared, 2);
  time += day;
  stats.record('rpc', b, shared, 4);
  time = start + 7 * day - 11 * hour;
  stats.record('rpc', a, shared, 8);
  time += 5 * hour;
  stats.record('rpc', b, shared, 16);
  time += hour;
  stats.record('stream_open', a, shared);
  stats.record(null, a, shared, 32);
  time += 5 * hour;
  stats.record('rpc', a, shared, 64);
  await stats.close();
  stats = await createAnalytics({ ...options, seenDevices: new Map() });
  const get = (type, params) => stats.query(type, new URLSearchParams(params));
  assert.deepEqual(get('hourly', { hours: 6 }).totals, {
    rpcCount: 1,
    streamOpens: 1,
    bytesRelayed: 96,
    uniqueHosts: 1,
    uniqueDevices: 1,
  });
  assert.deepEqual(get('hourly', { hours: 12 }).totals, {
    rpcCount: 3,
    streamOpens: 1,
    bytesRelayed: 120,
    uniqueHosts: 2,
    uniqueDevices: 1,
  });
  assert.equal(get('recent', { hostId: b }).events.length, 0);
  const first = get('summary', { hostId: a });
  assert.equal(first.d1Retention, 0);
  assert.equal(first.d7Retention, 1);
  assert.equal(first.heatmap.at(-1).hours[12].bytesRelayed, 32);
  assert.equal(get('summary', { hostId: b }).d1Retention, 1);
  assert.equal(get('summary', { hostId: b }).d7Retention, null);
});

test('legacy hour remains intact after mixed writes and reload, without inferring a route', async (t) => {
  let stats;
  const dataDir = await fixture(t, () => stats?.close());
  const counts = { rpcCount: 7, streamOpens: 1, bytesRelayed: 42 };
  const hourStart = start - hour / 2;
  await writeFile(
    join(dataDir, 'hourly-analytics.json'),
    JSON.stringify({
      hours: [[hourStart, { ...counts, hosts: [a, b], devices: [[shared, counts]] }]],
      devices: [
        { deviceId: shared, hostId: b, firstSeenAt: start, lastSeenAt: start, rpcCount: 7 },
      ],
    }),
  );
  const legacyEvent = {
    ts: new Date(start).toISOString(),
    hostId: b,
    deviceId: shared,
    kind: 'rpc',
    bytes: 2,
  };
  await writeFile(join(dataDir, 'recent-events.json'), JSON.stringify([legacyEvent]));
  const open = () => createAnalytics({ dataDir, seenDevices: new Map(), now: () => start });
  stats = await open();
  const get = (type, params) => stats.query(type, new URLSearchParams(params));
  assert.equal(get('summary', { deviceId: shared }).activeHostsToday, 0);
  assert.equal(get('summary', { deviceId: shared }).incomplete, true);
  assert.equal(get('hourly', {}).totals.uniqueHosts, 2);
  stats.record('rpc', a, shared, 10);
  await stats.close();
  stats = await open();
  for (const params of [{}, { deviceId: shared }])
    assert.equal(get('hourly', params).totals.rpcCount, 8);
  assert.equal(get('hourly', { hostId: a }).totals.rpcCount, 1);
  assert.equal(get('hourly', { hostId: a, deviceId: shared }).totals.bytesRelayed, 10);
  assert.equal(get('summary', { deviceId: shared }).activeHostsToday, 1);
  assert.deepEqual(get('recent', { hostId: b }).events, [legacyEvent]);
  assert.deepEqual(get('hourly', { hostId: b }).hourly, []);
  assert.deepEqual(get('hourly', { hostId: b }).incompleteHours, ['2026-02-10T17:00:00Z']);
  assert.equal(get('summary', { hostId: b }).legacyCohort, true);
  assert.equal(get('summary', { hostId: b }).heatmap.at(-1).hours[17].incomplete, true);
  assert.equal(get('summary', { hostId: other }).incomplete, false);
});
