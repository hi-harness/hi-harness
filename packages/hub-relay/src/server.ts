import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type ServerOptions } from 'node:https';
import { WebSocket, WebSocketServer } from 'ws';

// 20 MiB attachment encoded once for RPC and again after AEAD, plus framing.
const MAX_FRAME = 40 * 1024 * 1024;
export interface HubRelayOptions {
  host?: string;
  port?: number;
  tls?: ServerOptions;
  hostToken?: string;
  adminToken?: string;
  heartbeatMs?: number;
  maxRequestsPerMinute?: number;
  onWireFrame?(direction: string, frame: string): void;
}
function authorized(req: IncomingMessage, url: URL, expected: string) {
  const token =
    req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? url.searchParams.get('token');
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return token && timingSafeEqual(digest(token), digest(expected));
}
function reply(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}
function send(ws: WebSocket, packet: unknown) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_FRAME) return ws.terminate();
  ws.send(JSON.stringify(packet));
}
function parse(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object') return value;
  } catch {
    return {};
  }
  return {};
}
function address(req: IncomingMessage) {
  return req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
}
function requestUrl(req: IncomingMessage) {
  return URL.parse(req.url ?? '/', 'http://localhost');
}
export async function startHubRelayServer({
  host = '0.0.0.0',
  port = 8787,
  tls,
  hostToken = randomBytes(24).toString('base64url'),
  adminToken = randomBytes(24).toString('base64url'),
  maxRequestsPerMinute = 300,
  heartbeatMs = 15000,
  onWireFrame,
}: HubRelayOptions = {}) {
  if (!hostToken.trim() || !adminToken.trim() || hostToken === adminToken)
    throw new Error('Separate host and admin credentials required');
  const hosts = new Map<string, WebSocket>();
  const clients = new Map<string, { ws: WebSocket; owner: WebSocket; deviceId: string }>();
  const pending = new Map<
    string,
    { owner: WebSocket; finish(status: number, body: unknown): void }
  >();
  const rates = new Map<string, { count: number; reset: number }>();
  const counts = { rpcCount: 0, streamFrameCount: 0, rateLimitedCount: 0, authRejectedCount: 0 };
  function allowed(ip: string) {
    const now = Date.now();
    let rate = rates.get(ip);
    if (!rate || rate.reset <= now) {
      if (rates.size >= 16384) rates.delete(rates.keys().next().value!);
      rate = { count: 0, reset: now + 60000 };
      rates.set(ip, rate);
    }
    if (maxRequestsPerMinute <= 0 || ++rate.count <= maxRequestsPerMinute) return true;
    counts.rateLimitedCount++;
    return false;
  }
  function stats() {
    return {
      ok: true,
      service: 'hh-hub-relay',
      summary: { onlineHosts: hosts.size, activeStreams: clients.size, ...counts },
      hosts: Array.from(hosts.keys(), (hostId) => ({ hostId })),
      devices: Array.from(clients.values(), ({ deviceId }) => ({ deviceId })),
    };
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = requestUrl(req);
    if (!url) return reply(res, 400, { error: 'invalid_url' });
    const { pathname } = url;
    if (req.method === 'GET' && ['/healthz', '/health'].includes(pathname))
      return reply(res, 200, { ok: true, connectedHosts: hosts.size, activeStreams: clients.size });
    const ip = address(req);
    if (!allowed(ip)) return reply(res, 429, { error: 'rate_limited' });
    if (pathname.startsWith('/api/')) {
      if (!authorized(req, url, adminToken)) {
        counts.authRejectedCount++;
        return reply(res, 401, { error: 'admin_unauthorized' });
      }
      if (req.method === 'GET' && pathname === '/api/stats') return reply(res, 200, stats());
      const id = /^\/api\/hosts\/([a-f0-9]{16,64})\/disconnect$/i.exec(pathname)?.[1];
      if (req.method === 'POST' && id) {
        const target = hosts.get(id);
        target?.terminate();
        return reply(res, 200, { ok: true, disconnected: !!target });
      }
    }
    if (req.method === 'GET' && pathname === '/v1/relay/host-status') {
      const hostId = url.searchParams.get('hostId') ?? '';
      return reply(res, 200, { ok: true, hostId, online: hosts.has(hostId) });
    }
    if (pathname !== '/v1/relay/rpc') return reply(res, 404, { error: 'not_found' });
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.method !== 'POST') return reply(res, 405, { error: 'method_not_allowed' });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_FRAME) return reply(res, 413, { error: 'payload_too_large' });
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString();
    onWireFrame?.('c2h_rpc', text);
    const { targetHostId, envelope } = parse(text);
    if (typeof targetHostId !== 'string' || !envelope)
      return reply(res, 400, { error: 'invalid_packet' });
    const owner = hosts.get(targetHostId);
    if (!owner || owner.readyState !== WebSocket.OPEN)
      return reply(res, 503, { error: 'host_offline' });
    counts.rpcCount++;
    const reqId = randomUUID();
    const timer = setTimeout(() => finish(504, { error: 'relay_timeout' }), 20000);
    function clear() {
      clearTimeout(timer);
      pending.delete(reqId);
    }
    function finish(status: number, body: unknown) {
      clear();
      onWireFrame?.('h2c_rpc', JSON.stringify(body));
      reply(res, status, body);
    }
    pending.set(reqId, { owner, finish });
    res.once('close', clear);
    send(owner, { kind: 'rpc_req', reqId, clientIp: ip, envelope });
  }
  const server = tls ? createHttpsServer(tls) : createServer();
  server.on('request', (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 400, { error: 'request_failed' });
    });
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  const awaiting = new Set<WebSocket>();
  function track(ws: WebSocket) {
    ws.on('error', () => ws.terminate());
    ws.on('pong', () => awaiting.delete(ws));
    ws.on('close', () => awaiting.delete(ws));
  }
  function register(hostId: string, ws: WebSocket) {
    hosts.get(hostId)?.terminate();
    hosts.set(hostId, ws);
    track(ws);
    ws.on('message', (raw) => {
      if (hosts.get(hostId) !== ws) return;
      const text = String(raw);
      onWireFrame?.('host_ws', text);
      const { kind, reqId, streamId, status, envelope, ts } = parse(text);
      if (kind === 'ping') return send(ws, { kind: 'pong', ts });
      if (kind === 'rpc_res' && typeof reqId === 'string') {
        const rpc = pending.get(reqId);
        if (rpc?.owner === ws)
          rpc.finish(
            typeof status === 'number' && Number.isInteger(status) && status >= 200 && status < 600
              ? status
              : 502,
            { envelope },
          );
        return;
      }
      if (typeof streamId !== 'string') return;
      const client = clients.get(streamId);
      if (client?.owner !== ws) return;
      if (kind === 'stream_close') {
        clients.delete(streamId);
        client.ws.close();
      }
      if (kind === 'stream_frame') {
        counts.streamFrameCount++;
        onWireFrame?.('h2c_stream', JSON.stringify({ envelope }));
        send(client.ws, { envelope });
      }
    });
    ws.on('close', () => {
      if (hosts.get(hostId) === ws) hosts.delete(hostId);
      for (const rpc of pending.values())
        if (rpc.owner === ws) rpc.finish(503, { error: 'host_offline' });
      for (const [id, client] of clients)
        if (client.owner === ws) {
          clients.delete(id);
          client.ws.close();
        }
    });
  }
  server.on('upgrade', (req, socket, head) => {
    const reject = (status: string) =>
      socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n');
    const url = requestUrl(req);
    if (!url) return reject('400 Bad Request');
    const hostId = url.searchParams.get('hostId') ?? '';
    const ip = address(req);
    if (!allowed(ip)) return reject('429 Too Many Requests');
    if (url.pathname === '/v1/relay/host') {
      if (!authorized(req, url, hostToken)) {
        counts.authRejectedCount++;
        return reject('401 Unauthorized');
      }
      if (!/^[a-f0-9]{16,64}$/i.test(hostId)) return reject('400 Bad Request');
      return wss.handleUpgrade(req, socket, head, (ws) => register(hostId, ws));
    }
    if (url.pathname !== '/v1/relay/stream') return reject('404 Not Found');
    const owner = hosts.get(hostId);
    if (!owner || owner.readyState !== WebSocket.OPEN) return reject('503 Service Unavailable');
    const deviceId = url.searchParams.get('deviceId') ?? '';
    wss.handleUpgrade(req, socket, head, (ws) => {
      track(ws);
      const streamId = randomUUID();
      clients.set(streamId, { ws, owner, deviceId });
      send(owner, { kind: 'stream_open', streamId, clientIp: ip });
      ws.on('message', (raw) => {
        if (!clients.has(streamId)) return;
        if (!allowed(ip)) return ws.close(1008);
        const text = String(raw);
        onWireFrame?.('c2h_stream', text);
        counts.streamFrameCount++;
        send(owner, { kind: 'stream_frame', streamId, envelope: parse(text).envelope });
      });
      ws.on('close', () => {
        if (clients.delete(streamId)) send(owner, { kind: 'stream_close', streamId });
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addressInfo = server.address();
  if (!addressInfo || typeof addressInfo === 'string') throw new Error('Expected TCP listener');
  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          for (const ws of wss.clients) {
            if (awaiting.has(ws)) ws.terminate();
            else if (ws.readyState === WebSocket.OPEN) {
              awaiting.add(ws);
              ws.ping();
            }
          }
        }, heartbeatMs)
      : undefined;
  const display = host === '0.0.0.0' ? '127.0.0.1' : host.includes(':') ? '[' + host + ']' : host;
  return {
    url: (tls ? 'https' : 'http') + '://' + display + ':' + addressInfo.port,
    port: addressInfo.port,
    hostToken,
    adminToken,
    stats,
    async close() {
      clearInterval(heartbeat);
      for (const rpc of pending.values()) rpc.finish(503, { error: 'hub_closed' });
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
