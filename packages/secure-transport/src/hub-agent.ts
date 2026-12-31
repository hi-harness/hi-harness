import { randomBytes } from 'node:crypto';
import { cloudflareStunHost, createPeerSession } from './peer-session.js';
import { isHubStunHost, type HubPeerOptions } from './hub-peer.js';
import { isIP } from 'node:net';
import { WebSocket as Socket } from 'ws';
import type { SecureHost } from './server.js';
import { relayOrigin, type RelayPolicy } from './pairing.js';
export type HubState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
interface HubOptions extends RelayPolicy, HubPeerOptions {
  stunUrl?: string;
  stun?: { host?: string; port?: number };
  cloudflareStun?: boolean;
  relayUrl: string;
  secureHost: SecureHost;
  relayAuthToken?: string;
  WebSocketImpl?: typeof Socket;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  heartbeatMs?: number;
  connectTimeoutMs?: number;
  wakeCheckMs?: number;
  onState?(state: HubState): void;
  onError?(error: Error | null): void;
}
/**
 * Outbound Host-side Zero-Knowledge Hub Relay connector.
 * Allows a Runtime Host behind NAT/firewall to stay reachable via a public/private Hub
 * without exposing any plaintext, pairing codes, or Runtime tokens to the Hub.
 *
 * Resilience:
 * - WebSocket ping/pong heartbeat detects half-open/zombie TCP sockets.
 * - Sleep/wake wall-clock jump detector immediately probes & reconnects after OS sleep.
 * - Connect timeout prevents indefinite hangs when network interfaces are still waking.
 * - Bounded exponential backoff avoids reconnect storms while recovering fast.
 */
export function connectHostToHub({
  relayUrl,
  secureHost,
  relayAuthToken,
  createHubPeer,
  onHubDiagnostic,
  forceHubRelay,
  stunUrl,
  stun,
  cloudflareStun,
  WebSocketImpl = Socket,
  reconnectDelayMs = 1500,
  maxReconnectDelayMs = 10_000,
  heartbeatMs = 15_000,
  connectTimeoutMs = 10_000,
  wakeCheckMs = 5_000,
  onState,
  onError,
  ...policy
}: HubOptions) {
  const wsBase = relayOrigin(relayUrl, policy).replace(/^http/, 'ws');
  const qs = new URLSearchParams({ role: 'host', hostId: secureHost.hostId });
  if (createHubPeer || forceHubRelay) qs.set('pathVersion', '1');
  const host = stun?.host;
  const name = host && isIP(host) === 6 ? '[' + host + ']' : host;
  const custom =
    name && isHubStunHost(name) && name.toLowerCase() !== cloudflareStunHost
      ? 'stun:' + name + ':' + (stun?.port ?? 3478)
      : undefined;

  const targetUrl = `${wsBase}/v1/relay/host?${qs.toString()}`;

  let socket: Socket | null = null;
  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeProbeTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let alive = false;
  let lastWakeTick = Date.now();
  const streams = new Map<string, ReturnType<SecureHost['attachSyncStream']>>(); // streamId -> { onFrame, close }

  function clearSocketTimers() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    if (wakeProbeTimer) {
      clearTimeout(wakeProbeTimer);
      wakeProbeTimer = null;
    }
  }

  function sendJson(obj: unknown) {
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify(obj));
    }
  }

  function sendPing(ws: Socket) {
    if (!ws || ws.readyState !== 1) return;
    try {
      if (typeof ws.ping === 'function') {
        ws.ping();
      } else {
        ws.send(JSON.stringify({ kind: 'ping', ts: Date.now() }));
      }
    } catch {
      forceKillSocket(ws);
    }
  }

  function forceKillSocket(ws: Socket) {
    if (!ws) return;
    try {
      if (typeof ws.terminate === 'function') ws.terminate();
      else ws.close();
    } catch {}
  }

  function closeAllStreams() {
    const closing = [...streams.values()];
    streams.clear();
    for (const st of closing) st.close();
  }

  function connect() {
    if (stopped) return;
    clearSocketTimers();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    onState?.(retryAttempt > 0 ? 'reconnecting' : 'connecting');

    let ws: Socket;
    try {
      ws = new WebSocketImpl(targetUrl, {
        headers: relayAuthToken ? { authorization: 'Bearer ' + relayAuthToken } : {},
        maxPayload: 40 * 1024 * 1024,
      });
    } catch {
      onError?.(new Error('Hub WebSocket creation failed'));
      scheduleReconnect();
      return;
    }
    socket = ws;
    alive = false;
    let closedThisSocket = false;
    let hubForce: boolean | undefined;
    let pathCount = 0;

    const cleanupAndReconnect = () => {
      if (closedThisSocket) return;
      closedThisSocket = true;
      if (socket === ws) {
        clearSocketTimers();
        socket = null;
      }
      closeAllStreams();
      if (stopped) {
        onState?.('disconnected');
        return;
      }
      onState?.('reconnecting');
      scheduleReconnect();
    };

    const reportError = (err: unknown) => {
      if (stopped || closedThisSocket) return;
      const msg = err instanceof Error ? err.message : String(err ?? 'Hub WebSocket error');
      onError?.(new Error(msg));
    };

    if (connectTimeoutMs > 0) {
      connectTimer = setTimeout(() => {
        if (!closedThisSocket && ws.readyState !== 1) {
          reportError(new Error('Hub connection timed out'));
          forceKillSocket(ws);
          cleanupAndReconnect();
        }
      }, connectTimeoutMs);
    }

    const onOpen = () => {
      if (stopped || closedThisSocket) return;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      retryAttempt = 0;
      alive = true;
      onError?.(null);
      onState?.('connected');

      if (heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (stopped || closedThisSocket || socket !== ws) return;
          if (!alive) {
            reportError(new Error('Hub heartbeat timeout; reconnecting'));
            forceKillSocket(ws);
            cleanupAndReconnect();
            return;
          }
          alive = false;
          sendPing(ws);
        }, heartbeatMs);
      }
    };

    const onPong = () => {
      if (socket === ws) {
        alive = true;
        if (wakeProbeTimer) {
          clearTimeout(wakeProbeTimer);
          wakeProbeTimer = null;
        }
      }
    };

    const onMessage = async (raw: Socket.MessageEvent) => {
      if (stopped || closedThisSocket) return;
      alive = true;
      if (Buffer.isBuffer(raw.data) || raw.data instanceof ArrayBuffer) {
        const bytes = Buffer.isBuffer(raw.data) ? raw.data : Buffer.from(raw.data);
        const stream = streams.get(bytes.toString('ascii', 0, 36));
        if (stream) await stream.onBinary(bytes.subarray(36));
        return;
      }
      let packet;
      try {
        const text = String(raw.data);
        packet = JSON.parse(text);
      } catch {
        return;
      }

      if (!packet) return;
      if (
        packet.kind === 'path_policy' &&
        typeof packet.forceRelay === 'boolean' &&
        hubForce === undefined &&
        (createHubPeer || forceHubRelay)
      ) {
        hubForce = packet.forceRelay;
        return;
      }
      if (packet.kind === 'pong') {
        onPong();
        return;
      }
      if (packet.kind === 'ping') {
        sendJson({ kind: 'pong', ts: packet.ts ?? Date.now() });
        return;
      }

      const clientIp =
        typeof packet.clientIp === 'string' && packet.clientIp.length <= 64 && isIP(packet.clientIp)
          ? packet.clientIp
          : 'unknown';
      if (packet.kind === 'rpc_req' && packet.reqId) {
        const result = await secureHost.handleRpcEnvelope(packet.envelope, clientIp);
        if (socket !== ws) return;
        sendJson({
          kind: 'rpc_res',
          reqId: packet.reqId,
          status: result.status,
          envelope:
            hubForce !== undefined &&
            packet.envelope?.type === 'client_hello' &&
            result.status === 200
              ? { ...result.body, pathVersion: 1 }
              : result.body,
        });
        return;
      }

      if (packet.kind === 'stream_open' && packet.streamId) {
        const streamId = packet.streamId;
        if (streams.has(streamId)) return;
        const attached = secureHost.attachSyncStream({
          clientIp,
          binaryScreen: packet.binary === 1 && packet.screen === 1,
          openPath(deviceId) {
            if (socket !== ws || hubForce === undefined || pathCount >= 64) return;
            const connectionId = randomBytes(12).toString('hex');
            pathCount++;
            return createPeerSession(
              {
                ...(onHubDiagnostic ? { onHubDiagnostic } : {}),
                ...(createHubPeer ? { createHubPeer } : {}),
                forceHubRelay: hubForce || !!forceHubRelay,
              },
              {
                deviceId,
                connectionId,
                secureHost,
                ...(stunUrl
                  ? { stunUrl }
                  : {
                      ...(custom ? { stunUrl: custom } : {}),
                      ...(cloudflareStun ? { cloudflareStun } : {}),
                    }),
                report(state) {
                  if (state === 'closed') pathCount--;
                  if (!stopped && socket === ws)
                    sendJson({ kind: 'path_state', connectionId, deviceId, state });
                },
              },
            );
          },
          send(envelope) {
            sendJson({ kind: 'stream_frame', streamId, envelope });
          },
          close() {
            if (streams.delete(streamId)) {
              sendJson({ kind: 'stream_close', streamId });
            }
          },
        });
        streams.set(streamId, attached);
        return;
      }

      if (packet.kind === 'stream_frame' && packet.streamId) {
        const st = streams.get(packet.streamId);
        if (st) await st.onFrame(packet.envelope);
        return;
      }

      if (packet.kind === 'stream_close' && packet.streamId) {
        const st = streams.get(packet.streamId);
        if (st) {
          streams.delete(packet.streamId);
          st.close();
        }
      }
    };

    ws.on?.('pong', onPong);
    ws.onopen = onOpen;
    ws.onmessage = (event) => {
      void onMessage(event).catch(() => {
        reportError(new Error('Hub frame failed'));
        forceKillSocket(ws);
      });
    };
    ws.onclose = cleanupAndReconnect;
    ws.onerror = () => {
      if (stopped || closedThisSocket) return;
      reportError(new Error('Hub WebSocket connection error'));
      forceKillSocket(ws);
      cleanupAndReconnect();
    };
  }
  function scheduleReconnect() {
    if (stopped) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    const delay = Math.min(reconnectDelayMs * 2 ** Math.min(retryAttempt, 4), maxReconnectDelayMs);
    retryAttempt++;
    reconnectTimer = setTimeout(connect, delay);
  }

  // Sleep / wake detector: if wall-clock jumps forward by > 3x wakeCheckMs (OS slept),
  // immediately probe the active socket and force reconnect within 3s if half-open.
  const wakeWatcher =
    wakeCheckMs > 0
      ? setInterval(() => {
          const now = Date.now();
          const elapsed = now - lastWakeTick;
          lastWakeTick = now;
          if (stopped) return;
          if (elapsed > wakeCheckMs * 3) {
            if (socket && socket.readyState === 1) {
              const target = socket;
              alive = false;
              sendPing(target);
              if (wakeProbeTimer) clearTimeout(wakeProbeTimer);
              wakeProbeTimer = setTimeout(() => {
                if (!stopped && socket === target && !alive) {
                  onError?.(new Error('Resumed from sleep; reconnecting to Hub'));
                  forceKillSocket(target);
                }
              }, 3_000);
            } else if (!socket || socket.readyState !== 0) {
              retryAttempt = 0;
              connect();
            }
          }
        }, wakeCheckMs)
      : null;

  connect();

  return {
    reconnect() {
      if (stopped) return;
      retryAttempt = 0;
      if (socket) forceKillSocket(socket);
      else connect();
    },
    close() {
      stopped = true;
      if (wakeWatcher) clearInterval(wakeWatcher);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearSocketTimers();
      closeAllStreams();
      if (socket) forceKillSocket(socket);
      socket = null;
      onState?.('disconnected');
    },
  };
}
