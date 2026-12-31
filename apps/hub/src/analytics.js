import { prepareFilePath, readTextFile, writePrivateTextFile } from '@hi-harness/fs';
import { resolve, join } from 'node:path';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const midnight = (t) => Math.floor(t / DAY) * DAY;
const hourStart = (ts) => Math.floor(ts / HOUR) * HOUR;
const iso = (ts) => new Date(ts).toISOString();
export const validId = (id) => typeof id === 'string' && /^[a-f0-9]{16,64}$/i.test(id);
export function validRouteFilters(params) {
  return ['hostId', 'deviceId'].every(
    (key) => !params.has(key) || (params.getAll(key).length === 1 && validId(params.get(key))),
  );
}
const counts = () => ({ rpcCount: 0, streamOpens: 0, bytesRelayed: 0 });

// Use wall-clock fields as calendar keys only. Stored buckets remain UTC instants.
function localHourFor(timeZone) {
  if (timeZone === 'UTC') return hourStart;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  });
  const cache = new Map();
  return (ts) => {
    const start = hourStart(ts);
    if (!cache.has(start)) {
      const fields = {};
      for (const { type, value } of formatter.formatToParts(start)) {
        if (type !== 'literal') fields[type] = Number(value);
      }
      cache.set(
        start,
        Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute),
      );
    }
    return hourStart(cache.get(start) + (ts - start));
  };
}

// Return only fixed labels. Never retain raw User-Agent text.
export function uaHint(ua = '') {
  if (/CFNetwork|Darwin\//i.test(ua)) return 'iOS App';
  const os = /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
      ? 'iPad'
      : /Android/i.test(ua)
        ? 'Android'
        : /Macintosh/i.test(ua)
          ? 'Mac'
          : /Windows/i.test(ua)
            ? 'Windows'
            : /Linux/i.test(ua)
              ? 'Linux'
              : '';
  const browser = /MicroMessenger/i.test(ua)
    ? 'WeChat'
    : /DingTalk/i.test(ua)
      ? 'DingTalk'
      : /Edg/i.test(ua)
        ? 'Edge'
        : /Firefox|FxiOS/i.test(ua)
          ? 'Firefox'
          : /Chrome|CriOS/i.test(ua)
            ? 'Chrome'
            : /Safari/i.test(ua)
              ? 'Safari'
              : '';
  return [os, browser].filter(Boolean).join(' · ') || undefined;
}

export async function createAnalytics({
  logHours = 24,
  logRetention,
  dataDir,
  statsFile,
  seenDevices,
  now = Date.now,
}) {
  if (logRetention !== undefined) {
    const units = /^(\d+)([hd])$/i.exec(logRetention);
    if (!units) throw new Error('Expected log retention in hours or days');
    logHours = Number(units[1]) * (units[2].toLowerCase() === 'd' ? 24 : 1);
  }
  if (!Number.isFinite(logHours) || logHours <= 0) throw new Error('Invalid log hours');
  const recentFile = dataDir ? join(dataDir, 'recent-events.json') : undefined;
  if (dataDir) {
    await prepareFilePath(resolve(recentFile));
    statsFile ||= join(dataDir, 'hourly-analytics.json');
  }
  const recent = new Map();
  const buckets = new Map();
  // Rebuild the per-host cohorts from durable hourly evidence, never the last route.
  const firstByHost = new Map();
  const legacyHosts = new Set();
  function remember(hostId, deviceId, hour) {
    let devices = firstByHost.get(hostId);
    if (!devices) firstByHost.set(hostId, (devices = new Map()));
    if (!devices.has(deviceId) || devices.get(deviceId) > hour) devices.set(deviceId, hour);
  }
  let sequence = 0,
    timer,
    writing = Promise.resolve();
  let expiry;
  function armExpiry() {
    if (expiry || !recent.size) return;
    const first = recent.values().next().value;
    const wait = Math.max(1, first.time + logHours * HOUR - now() + 1);
    expiry = setTimeout(
      () => {
        expiry = undefined;
        prune(now());
        if (recentFile) schedule();
        armExpiry();
      },
      Math.min(wait, 2147483647),
    ).unref();
  }
  function prune(ts) {
    for (const [id, event] of recent) {
      if (recent.size <= 5000 && event.time >= ts - logHours * HOUR) break;
      recent.delete(id);
    }
  }
  if (statsFile) {
    try {
      const saved = JSON.parse(await readTextFile(statsFile));
      for (const [hour, b] of saved.hours) {
        // Snapshot the original membership once, even when new traffic hits this same hour.
        const legacy = b.byHost
          ? b.legacy
          : { hosts: b.hosts, devices: b.devices.map(([id]) => id) };
        for (const host of legacy?.hosts ?? []) legacyHosts.add(host);
        const byHost = new Map();
        for (const [host, row] of b.byHost ?? []) {
          byHost.set(host, { ...row, devices: new Map(row.devices) });
          for (const [id] of row.devices) remember(host, id, hour);
        }
        buckets.set(hour, {
          ...b,
          legacy,
          hosts: new Set(b.hosts),
          devices: new Map(b.devices),
          byHost,
        });
      }
      for (const d of saved.devices)
        if (validId(d.deviceId) && validId(d.hostId))
          seenDevices.set(d.deviceId, { ...d, onlineStreams: 0 });
      prune(now());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (recentFile) {
    try {
      for (const event of JSON.parse(await readTextFile(recentFile)))
        recent.set(++sequence, { time: Date.parse(event.ts), event });
      prune(now());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  async function save() {
    prune(now());
    const hours = [...buckets].map(([hour, b]) => [
      hour,
      {
        ...b,
        hosts: [...b.hosts],
        devices: [...b.devices],
        byHost: [...b.byHost].map(([host, row]) => [host, { ...row, devices: [...row.devices] }]),
      },
    ]);
    await atomic(statsFile, { hours, devices: [...seenDevices.values()] });
    if (recentFile)
      await atomic(
        recentFile,
        [...recent.values()].map((r) => r.event),
      );
  }
  function atomic(file, value) {
    return writePrivateTextFile(resolve(file), JSON.stringify(value));
  }
  function schedule() {
    if (statsFile && !timer)
      timer = setTimeout(() => {
        timer = undefined;
        writing = writing.then(save).catch(() => console.error('Failed to save Hub statistics'));
      }, 1000).unref();
  }
  function record(kind, hostId, id, bytes = 0, hint) {
    const time = now(),
      hour = hourStart(time);
    const deviceId = validId(id) ? id : undefined;
    const device = seenDevices.get(deviceId);
    if (device) {
      device.lastSeenAt = time;
      if (hint) device.uaHint = hint;
    }
    const uaHint = hint ?? device?.uaHint;
    const ts = iso(time);
    const bucket = buckets.get(hour) ?? {
      ...counts(),
      hosts: new Set(),
      devices: new Map(),
      byHost: new Map(),
    };
    buckets.set(hour, bucket);
    bucket.hosts.add(hostId);
    function add(row) {
      row.bytesRelayed += bytes;
      if (kind === 'rpc') row.rpcCount++;
      if (kind === 'stream_open') row.streamOpens++;
    }
    let host = bucket.byHost.get(hostId);
    if (!host) bucket.byHost.set(hostId, (host = { ...counts(), devices: new Map() }));
    function accumulate(target) {
      add(target);
      if (!deviceId) return;
      let row = target.devices.get(deviceId);
      if (!row) {
        row = counts();
        target.devices.set(deviceId, row);
        if (target === host) remember(hostId, deviceId, hour);
      }
      add(row);
      row.lastSeenAt = ts;
      if (target === bucket) row.uaHint = uaHint;
      else if (hint) row.uaHint = hint;
    }
    accumulate(bucket);
    accumulate(host);
    // Stream frames and RPC responses contribute bytes without creating extra events.
    if (kind)
      recent.set(++sequence, { time, event: { ts, kind, hostId, deviceId, uaHint, bytes } });
    prune(time);
    armExpiry();
    schedule();
  }

  function scope(bucket, hostId, id) {
    const group = hostId ? bucket?.byHost.get(hostId) : bucket;
    const row = id ? group?.devices.get(id) : group;
    const legacy = bucket?.legacy;
    const incomplete = Boolean(
      legacy &&
        (hostId || id) &&
        (!hostId || legacy.hosts.includes(hostId)) &&
        (!id || legacy.devices.includes(id)),
    );
    if (!row) return { incomplete, hosts: [], devices: [] };
    const hosts = hostId
      ? [hostId]
      : id
        ? [...bucket.byHost].filter(([, host]) => host.devices.has(id)).map(([host]) => host)
        : bucket.hosts;
    return { row, incomplete, hosts, devices: id ? [id] : group.devices.keys() };
  }

  function summary(time, days, hostId, id, localHour) {
    let incomplete = false;
    const today = midnight(localHour(time));
    const daily = new Set(),
      weekly = new Set(),
      hosts = new Set();
    const heatmap = [];

    // Look up only the requested dates, including both occurrences of a repeated hour.
    const byDay = new Map();
    function bucketsForDay(day) {
      if (byDay.has(day)) return byDay.get(day);
      const entries = [];
      // UTC+14 through UTC-12 covers the possible UTC hours of this local date.
      for (let ts = day - 14 * HOUR; ts < day + DAY + 12 * HOUR; ts += HOUR) {
        const bucket = buckets.get(ts);
        if (!bucket) continue;
        const local = localHour(ts);
        if (midnight(local) === day) entries.push({ hour: (local - day) / HOUR, bucket });
      }
      byDay.set(day, entries);
      return entries;
    }

    for (let i = Math.max(days, 7) - 1; i >= 0; i--) {
      const start = today - i * DAY;
      const hours = Array.from({ length: 24 }, (_, hour) => ({
        hour,
        ...counts(),
        activeDevices: 0,
        incomplete: false,
      }));
      const devices = new Map();
      for (const { hour, bucket } of bucketsForDay(start)) {
        const view = scope(bucket, hostId, id);
        const cell = hours[hour];
        incomplete ||= view.incomplete;
        cell.incomplete ||= view.incomplete;
        if (!view.row) continue;
        cell.rpcCount += view.row.rpcCount;
        cell.streamOpens += view.row.streamOpens;
        cell.bytesRelayed += view.row.bytesRelayed;
        if (!devices.has(hour)) devices.set(hour, new Set());
        const active = devices.get(hour);
        for (const key of view.devices) {
          active.add(key);
          if (i === 0) daily.add(key);
          if (i < 7) weekly.add(key);
        }
        cell.activeDevices = active.size;
        if (i === 0) for (const host of view.hosts) hosts.add(host);
      }
      if (i < days) heatmap.push({ day: iso(start).slice(0, 10), hours });
    }
    function retention(offset) {
      let eligible = 0,
        returned = 0;
      const cohort = hostId ? firstByHost.get(hostId) : seenDevices;
      if (!cohort) return null;
      for (const [key, value] of id ? [[id, cohort.get(id)]] : cohort) {
        if (value === undefined) continue;
        const target = midnight(localHour(hostId ? value : value.firstSeenAt)) + offset * DAY;
        if (target > today) continue;
        eligible++;
        if (!hostId && localHour(value.lastSeenAt) < target) continue;
        for (const { bucket } of bucketsForDay(target)) {
          if ((hostId ? bucket?.byHost.get(hostId) : bucket)?.devices.has(key)) {
            returned++;
            break;
          }
        }
      }
      return eligible ? returned / eligible : null;
    }
    return {
      ok: true,
      incomplete,
      legacyCohort: legacyHosts.has(hostId),
      todayActiveDevices: daily.size,
      active7dDevices: weekly.size,
      activeHostsToday: hosts.size,
      d1Retention: retention(1),
      d7Retention: retention(7),
      heatmap,
    };
  }
  function query(type, params) {
    const hours = Number(params.get('hours') ?? (type === 'recent' ? logHours : 24)),
      limit = Number(params.get('limit') ?? 200),
      hostId = params.get('hostId'),
      id = params.get('deviceId');
    if (
      !(hours > 0 && Number.isFinite(hours)) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 5000 ||
      !validRouteFilters(params)
    )
      return { error: 'invalid_query' };
    const time = now();
    prune(time);
    if (type === 'summary') {
      const days = Number(params.get('days') ?? 7);
      if (!Number.isInteger(days) || days < 1 || days > 365) return { error: 'invalid_days' };
      const zone = params.get('timeZone') ?? 'UTC';
      if (params.getAll('timeZone').length > 1 || !zone || zone.length > 128)
        return { error: 'invalid_time_zone' };
      let localHour;
      try {
        localHour = localHourFor(zone);
      } catch (error) {
        if (error instanceof RangeError) return { error: 'invalid_time_zone' };
        throw error;
      }
      return summary(time, days, hostId, id, localHour);
    }
    if (type === 'recent') {
      const events = [...recent.values()]
        .reverse()
        .filter(
          (r) =>
            r.time >= time - hours * HOUR &&
            (!hostId || r.event.hostId === hostId) &&
            (!id || r.event.deviceId === id),
        )
        .slice(0, limit)
        .map((r) => r.event);
      return { ok: true, events, logHours };
    }
    const rows = [],
      incompleteHours = [];
    const hosts = new Set(),
      devices = new Set(),
      totals = counts();
    const end = hourStart(time);
    function collect(start, bucket) {
      if (!bucket) return;
      const hour = iso(start).replace('.000Z', 'Z');
      const view = scope(bucket, hostId, id);
      if (view.incomplete) incompleteHours.push(hour);
      if (!view.row) return;
      for (const host of view.hosts) hosts.add(host);
      for (const key of view.devices) devices.add(key);
      for (const key of Object.keys(totals)) totals[key] += view.row[key];
      if (id) rows.push({ hour, deviceId: id, ...view.row });
      else {
        const { rpcCount, streamOpens, bytesRelayed } = view.row;
        rows.push({
          hour,
          rpcCount,
          streamOpens,
          bytesRelayed,
          uniqueHosts: hostId ? 1 : bucket.hosts.size,
          uniqueDevices: view.row.devices.size,
        });
      }
    }
    if (hours < buckets.size) {
      for (let i = Math.ceil(hours) - 1; i >= 0; i--)
        collect(end - i * HOUR, buckets.get(end - i * HOUR));
    } else {
      for (const [start, bucket] of buckets)
        if (start > end - hours * HOUR && start <= end) collect(start, bucket);
    }
    return {
      ok: true,
      currentHour: iso(end),
      hourly: rows,
      incompleteHours,
      totals: { ...totals, uniqueHosts: hosts.size, uniqueDevices: devices.size },
    };
  }
  armExpiry();
  return {
    logHours,
    record,
    query,
    async close() {
      clearTimeout(expiry);
      clearTimeout(timer);
      await writing;
      if (statsFile) await save();
    },
  };
}
