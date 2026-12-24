#!/usr/bin/env node
import { readTextFile } from '@hi-harness/fs';
import { startHubRelayServer } from './server.js';

const args = process.argv.slice(2);
function flag(name, fallback = '') {
  const idx = args.indexOf(`--${name}`);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--')) return args[idx + 1];
  return fallback;
}

if (args.includes('--help')) {
  console.log(
    'pnpm hub:start [--host ADDRESS] [--port PORT] [--cert FILE --key FILE] [--ice-servers URLS_OR_JSON] [--log-retention 1d | --log-hours 24] [--data-dir DIR] [--stats-file FILE]\nSet HUB_HOST_TOKEN and HUB_ADMIN_TOKEN to distinct secrets.',
  );
  process.exit(0);
}

function parseIceServersEnv(raw) {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) return JSON.parse(trimmed);
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

const host = flag('host', process.env.HUB_HOST ?? '0.0.0.0');
const port = Number(flag('port', process.env.HUB_PORT ?? '8787'));
const hostToken = flag('host-token', process.env.HUB_HOST_TOKEN ?? '');
const adminToken = flag('admin-token', process.env.HUB_ADMIN_TOKEN ?? '');
const certPath = flag('cert', process.env.HUB_TLS_CERT ?? '');
const keyPath = flag('key', process.env.HUB_TLS_KEY ?? '');

if (!hostToken || !adminToken)
  throw new Error('Set HUB_HOST_TOKEN and HUB_ADMIN_TOKEN to distinct secrets.');
if (Boolean(certPath) !== Boolean(keyPath))
  throw new Error('Set both HUB_TLS_CERT and HUB_TLS_KEY.');

const tls =
  certPath && keyPath
    ? { cert: await readTextFile(certPath), key: await readTextFile(keyPath) }
    : undefined;

const dataDir = flag('data-dir', process.env.HUB_DATA_DIR);
const iceServers = parseIceServersEnv(flag('ice-servers', process.env.HUB_ICE_SERVERS ?? ''));
const relay = await startHubRelayServer({
  host,
  port,
  tls,
  dataDir,
  iceServers,
  logRetention: flag('log-retention', process.env.HUB_LOG_RETENTION) || undefined,
  logHours: Number(flag('log-hours', process.env.HUB_LOG_HOURS ?? '24')),
  statsFile: flag('stats-file', process.env.HUB_STATS_FILE),
  hostToken: hostToken || undefined,
  adminToken: adminToken || undefined,
});

console.info(
  `Zero-Knowledge Hub Relay listening on ${host}:${relay.port} (${relay.tls ? 'HTTPS/WSS' : 'HTTP/WS'})`,
);
console.info(`  dataDir: ${dataDir || 'none'} · logRetention: ${relay.logHours}h`);
console.info(`  Admin UI:    ${relay.adminUrl}`);
console.info(`  Health:      GET  ${relay.url}/healthz`);
console.info(
  `  Host WS:     WS   ${relay.url.replace(/^http/, 'ws')}/v1/relay/host?hostId=<hostId>`,
);
console.info(`  Client RPC:  POST ${relay.url}/v1/relay/rpc`);
console.info(
  `  Client WS:   WS   ${relay.url.replace(/^http/, 'ws')}/v1/relay/stream?hostId=<hostId>`,
);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await relay.close();
    process.exit(0);
  });
}
