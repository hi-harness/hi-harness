import './distribution.mjs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { root } from './workspaces.mjs';
import { loadConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';

const accounts = ['developer-a', 'developer-b'].map((accountId) => ({
  accountId,
  token: randomBytes(32).toString('base64url'),
}));
const websitePort = Number(process.env.HH_WEBSITE_PORT ?? 4318);
if (!Number.isInteger(websitePort) || websitePort < 1 || websitePort > 65535)
  throw new Error('Invalid HH_WEBSITE_PORT');
const websiteUrl = 'http://127.0.0.1:' + websitePort;
const config = await loadConfig({
  ...process.env,
  HH_API_TOKEN: undefined,
  HH_ACCOUNTS_JSON: JSON.stringify(accounts),
  HH_DEBUG_EXECUTION: 'echo',
  HH_DATABASE_PATH: process.env.HH_DATABASE_PATH ?? path.join(root, '.runtime/debug.sqlite'),
  HH_ALLOWED_ORIGINS: websiteUrl,
});
// This launcher promises a local Echo fixture even when the user's hh.json enables Runtime.
delete config.runtimeConfigPath;
delete config.ingestionConfigPath;
delete config.ingestionScope;
delete config.decision;
delete config.storage.legacyScope;
delete config.storage.legacyWorkspaceId;
config.plugins = Object.fromEntries(
  Object.entries(config.plugins).filter(([id]) => id === 'debug-tools'),
);
delete config.pluginCatalog;
config.pluginDefaults = Object.fromEntries(
  Object.entries(config.pluginDefaults ?? {}).filter(([id]) => id === 'debug-tools'),
);
const runtime = await startRuntimeService(config);
const routes = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/debug.js', ['debug.js', 'application/javascript; charset=utf-8']],
  ['/debug.js.map', ['debug.js.map', 'application/json']],
  ['/debug.css', ['debug.css', 'text/css; charset=utf-8']],
]);
const server = createServer((request, response) => {
  void (async () => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'",
    );
    if (
      request.method !== 'GET' ||
      request.headers.host !== new URL(websiteUrl).host ||
      (request.headers.origin && request.headers.origin !== websiteUrl) ||
      request.headers['sec-fetch-site'] === 'cross-site'
    ) {
      response.writeHead(403);
      response.end('Forbidden');
      return;
    }
    const pathname = new URL(request.url, websiteUrl).pathname;
    if (pathname === '/dev-config') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ gatewayUrl: runtime.url, accounts }));
      return;
    }
    const resource = routes.get(pathname);
    if (!resource) {
      response.writeHead(404);
      response.end('Not found');
      return;
    }
    const bytes = await readFile(path.join(root, 'apps/website/dist/debug', resource[0]));
    response.writeHead(200, { 'Content-Type': resource[1] });
    response.end(bytes);
  })().catch(() => {
    response.writeHead(500);
    response.end('Preview error');
  });
});
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(websitePort, '127.0.0.1', resolve);
  });
} catch (error) {
  await runtime.stop();
  throw error;
}
console.info('Developer console: ' + websiteUrl);
console.info('Gateway: ' + runtime.url + ' · DEBUG ECHO (no real Agent Runtime)');
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
  await runtime.stop();
};
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
