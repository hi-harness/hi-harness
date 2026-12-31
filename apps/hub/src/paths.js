import { validId } from './analytics.js';

const STATES = new Set(['probing', 'udp', 'tcp', 'p2p', 'forced', 'fallback', 'unsupported']);
const MAX_PATHS_PER_HOST = 1024;
const REPORT_TTL_MS = 90_000;

// Reports belong to one authenticated Host socket. Keep them out of durable usage records.
export function expirePaths(paths, now) {
  for (const [id, path] of paths) {
    if (now - path.reportedAt <= REPORT_TTL_MS) break;
    paths.delete(id);
  }
}

export function reportPath(paths, { connectionId, deviceId, state }) {
  if (!validId(connectionId) || !validId(deviceId) || (state !== 'closed' && !STATES.has(state)))
    return;
  const reportedAt = Date.now();
  expirePaths(paths, reportedAt);
  const previous = paths.get(connectionId);
  if (previous && previous.deviceId !== deviceId) return;
  // Refresh in timestamp order so expiry only visits stale entries.
  paths.delete(connectionId);
  if (state === 'closed' || paths.size >= MAX_PATHS_PER_HOST) return;
  paths.set(connectionId, {
    deviceId,
    state,
    reportedAt,
  });
}

export function livePaths(hostEntries, details, params) {
  const host = params?.get('hostId');
  const device = params?.get('deviceId');
  const now = Date.now();
  const paths = [];
  const pathCounts = Object.fromEntries([...STATES].map((state) => [state, 0]));
  for (const [hostId, entry] of hostEntries) {
    if (!entry.paths || entry.ws.readyState !== entry.ws.OPEN || (host && host !== hostId))
      continue;
    expirePaths(entry.paths, now);
    for (const [connectionId, path] of entry.paths) {
      if (device && device !== path.deviceId) continue;
      pathCounts[path.state]++;
      if (details && paths.length < 100) {
        paths.push({
          hostId,
          connectionId,
          deviceId: path.deviceId,
          state: path.state,
          reportedAt: new Date(path.reportedAt).toISOString(),
        });
      }
    }
  }
  return { pathCounts, paths };
}
