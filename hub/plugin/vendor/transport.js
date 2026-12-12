// hub-agent.js
import { isIP } from "node:net";
import { WebSocket as Socket } from "ws";

// crypto.js
var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function toBase64Url(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== "undefined")
    return Buffer.from(u8).toString("base64url");
  let output = "";
  let buffer = 0, bits = 0;
  for (const byte of u8) {
    buffer = buffer << 8 | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      output += alphabet[buffer >>> bits & 63];
    }
  }
  if (bits)
    output += alphabet[buffer << 6 - bits & 63];
  return output;
}
function fromBase64Url(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9_-]+$/.test(str) || str.length % 4 === 1)
    throw new Error("Expected base64url string");
  if (typeof Buffer !== "undefined")
    return new Uint8Array(Buffer.from(str, "base64url"));
  const out = new Uint8Array(Math.floor(str.length * 3 / 4));
  let index = 0, buffer = 0, bits = 0;
  for (const char of str) {
    buffer = buffer << 6 | alphabet.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = buffer >>> bits;
    }
  }
  return out;
}

// pairing.js
var SPKI_FP_PATTERN = /^[A-Za-z0-9_-]{43}$/;
function relayOrigin(value, policy = {}) {
  if (typeof value !== "string" || !/^(https?|wss?):\/\/[^\s/@?#\\]+\/?$/.test(value))
    throw new Error("invalid_relay_origin");
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "wss:" && !(policy.allowInsecureLoopbackHttp && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
    throw new Error("insecure_relay_origin");
  return url.origin;
}
function validateRoute(input, policy) {
  if (input.transport === "hub") {
    if (input.directUrl !== void 0 || input.tlsFingerprintSha256 !== void 0)
      throw new Error("invalid_transport");
    relayOrigin(input.relayUrl ?? "", policy);
  } else if (input.transport === "direct-e2ee") {
    if (input.relayUrl !== void 0 || !relayOrigin(input.directUrl ?? "").startsWith("https://"))
      throw new Error("invalid_direct_origin");
    const pin = input.tlsFingerprintSha256;
    if (pin !== void 0 && (typeof pin !== "string" || !SPKI_FP_PATTERN.test(pin) || toBase64Url(fromBase64Url(pin)) !== pin))
      throw new Error("invalid_tls_fingerprint");
  } else
    throw new Error("invalid_transport");
}
function validate(input, policy) {
  if (input?.v !== 1 || typeof input.hostId !== "string" || !/^[a-f0-9]{24}$/.test(input.hostId) || typeof input.hostName !== "string" || !input.hostName.trim() || input.hostName.length > 64 || /[\x00-\x1f]/.test(input.hostName))
    throw new Error("invalid_host");
  for (const [key, size] of [
    [input.hostSignPublic, 32],
    [input.hostDhPublic, 32],
    [input.pairCode, 24]
  ]) {
    const bytes = fromBase64Url(key);
    if (bytes.length !== size || toBase64Url(bytes) !== key)
      throw new Error("invalid_pairing_material");
  }
  if (typeof input.expiresAt !== "string" || !Number.isFinite(Date.parse(input.expiresAt)) || new Date(input.expiresAt).toISOString() !== input.expiresAt || Date.parse(input.expiresAt) <= Date.now())
    throw new Error("invalid_or_expired_invite");
  validateRoute(input, policy);
  const { v, transport, hostId, hostName, hostSignPublic, hostDhPublic, pairCode, relayUrl, directUrl, tlsFingerprintSha256, expiresAt } = input;
  const invite = {
    v,
    transport,
    hostId,
    hostName,
    hostSignPublic,
    hostDhPublic,
    pairCode,
    ...relayUrl ? { relayUrl } : {},
    ...directUrl ? { directUrl } : {},
    ...tlsFingerprintSha256 ? { tlsFingerprintSha256 } : {},
    expiresAt
  };
  if (Object.keys(input).length !== Object.keys(invite).length)
    throw new Error("unexpected_invite_field");
  return invite;
}
function formatHubPairingUri(input, policy = {}) {
  const validated = validate(input, policy);
  return "hhpair://v1?d=" + toBase64Url(new TextEncoder().encode(JSON.stringify(validated)));
}

// hub-agent.js
function connectHostToHub({ relayUrl, secureHost, relayAuthToken, WebSocketImpl = Socket, reconnectDelayMs = 1500, maxReconnectDelayMs = 1e4, heartbeatMs = 15e3, connectTimeoutMs = 1e4, wakeCheckMs = 5e3, onState, onError, ...policy }) {
  const wsBase = relayOrigin(relayUrl, policy).replace(/^http/, "ws");
  const qs = new URLSearchParams({ role: "host", hostId: secureHost.hostId });
  const targetUrl = `${wsBase}/v1/relay/host?${qs.toString()}`;
  let socket = null;
  let stopped = false;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let connectTimer = null;
  let wakeProbeTimer = null;
  let retryAttempt = 0;
  let alive = false;
  let lastWakeTick = Date.now();
  const streams = /* @__PURE__ */ new Map();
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
  function sendJson(obj) {
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify(obj));
    }
  }
  function sendPing(ws) {
    if (!ws || ws.readyState !== 1)
      return;
    try {
      if (typeof ws.ping === "function") {
        ws.ping();
      } else {
        ws.send(JSON.stringify({ kind: "ping", ts: Date.now() }));
      }
    } catch {
      forceKillSocket(ws);
    }
  }
  function forceKillSocket(ws) {
    if (!ws)
      return;
    try {
      if (typeof ws.terminate === "function")
        ws.terminate();
      else
        ws.close();
    } catch {
    }
  }
  function closeAllStreams() {
    const closing = [...streams.values()];
    streams.clear();
    for (const st of closing)
      st.close();
  }
  function connect() {
    if (stopped)
      return;
    clearSocketTimers();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    onState?.(retryAttempt > 0 ? "reconnecting" : "connecting");
    let ws;
    try {
      ws = new WebSocketImpl(targetUrl, {
        headers: relayAuthToken ? { authorization: "Bearer " + relayAuthToken } : {},
        maxPayload: 40 * 1024 * 1024
      });
    } catch {
      onError?.(new Error("Hub WebSocket creation failed"));
      scheduleReconnect();
      return;
    }
    socket = ws;
    alive = false;
    let closedThisSocket = false;
    const cleanupAndReconnect = () => {
      if (closedThisSocket)
        return;
      closedThisSocket = true;
      if (socket === ws) {
        clearSocketTimers();
        socket = null;
      }
      closeAllStreams();
      if (stopped) {
        onState?.("disconnected");
        return;
      }
      onState?.("reconnecting");
      scheduleReconnect();
    };
    const reportError = (err) => {
      if (stopped || closedThisSocket)
        return;
      const msg = err instanceof Error ? err.message : String(err ?? "Hub WebSocket error");
      onError?.(new Error(msg));
    };
    if (connectTimeoutMs > 0) {
      connectTimer = setTimeout(() => {
        if (!closedThisSocket && ws.readyState !== 1) {
          reportError(new Error("Hub connection timed out"));
          forceKillSocket(ws);
          cleanupAndReconnect();
        }
      }, connectTimeoutMs);
    }
    const onOpen = () => {
      if (stopped || closedThisSocket)
        return;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      retryAttempt = 0;
      alive = true;
      onError?.(null);
      onState?.("connected");
      if (heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (stopped || closedThisSocket || socket !== ws)
            return;
          if (!alive) {
            reportError(new Error("Hub heartbeat timeout; reconnecting"));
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
    const onMessage = async (raw) => {
      if (stopped || closedThisSocket)
        return;
      alive = true;
      let packet;
      try {
        const text = String(raw.data);
        packet = JSON.parse(text);
      } catch {
        return;
      }
      if (!packet)
        return;
      if (packet.kind === "pong") {
        onPong();
        return;
      }
      if (packet.kind === "ping") {
        sendJson({ kind: "pong", ts: packet.ts ?? Date.now() });
        return;
      }
      const clientIp = typeof packet.clientIp === "string" && packet.clientIp.length <= 64 && isIP(packet.clientIp) ? packet.clientIp : "unknown";
      if (packet.kind === "rpc_req" && packet.reqId) {
        const result = await secureHost.handleRpcEnvelope(packet.envelope, clientIp);
        if (socket !== ws)
          return;
        sendJson({
          kind: "rpc_res",
          reqId: packet.reqId,
          status: result.status,
          envelope: result.body
        });
        return;
      }
      if (packet.kind === "stream_open" && packet.streamId) {
        const streamId = packet.streamId;
        if (streams.has(streamId))
          return;
        const attached = secureHost.attachSyncStream({
          clientIp,
          send(envelope) {
            sendJson({ kind: "stream_frame", streamId, envelope });
          },
          close() {
            if (streams.delete(streamId)) {
              sendJson({ kind: "stream_close", streamId });
            }
          }
        });
        streams.set(streamId, attached);
        return;
      }
      if (packet.kind === "stream_frame" && packet.streamId) {
        const st = streams.get(packet.streamId);
        if (st)
          await st.onFrame(packet.envelope);
        return;
      }
      if (packet.kind === "stream_close" && packet.streamId) {
        const st = streams.get(packet.streamId);
        if (st) {
          streams.delete(packet.streamId);
          st.close();
        }
      }
    };
    ws.on?.("pong", onPong);
    ws.onopen = onOpen;
    ws.onmessage = (event) => {
      void onMessage(event).catch(() => {
        reportError(new Error("Hub frame failed"));
        forceKillSocket(ws);
      });
    };
    ws.onclose = cleanupAndReconnect;
    ws.onerror = () => {
      if (stopped || closedThisSocket)
        return;
      reportError(new Error("Hub WebSocket connection error"));
      forceKillSocket(ws);
      cleanupAndReconnect();
    };
  }
  function scheduleReconnect() {
    if (stopped)
      return;
    if (reconnectTimer)
      clearTimeout(reconnectTimer);
    const delay = Math.min(reconnectDelayMs * 2 ** Math.min(retryAttempt, 4), maxReconnectDelayMs);
    retryAttempt++;
    reconnectTimer = setTimeout(connect, delay);
  }
  const wakeWatcher = wakeCheckMs > 0 ? setInterval(() => {
    const now = Date.now();
    const elapsed = now - lastWakeTick;
    lastWakeTick = now;
    if (stopped)
      return;
    if (elapsed > wakeCheckMs * 3) {
      if (socket && socket.readyState === 1) {
        const target = socket;
        alive = false;
        sendPing(target);
        if (wakeProbeTimer)
          clearTimeout(wakeProbeTimer);
        wakeProbeTimer = setTimeout(() => {
          if (!stopped && socket === target && !alive) {
            onError?.(new Error("Resumed from sleep; reconnecting to Hub"));
            forceKillSocket(target);
          }
        }, 3e3);
      } else if (!socket || socket.readyState !== 0) {
        retryAttempt = 0;
        connect();
      }
    }
  }, wakeCheckMs) : null;
  connect();
  return {
    reconnect() {
      if (stopped)
        return;
      retryAttempt = 0;
      if (socket)
        forceKillSocket(socket);
      else
        connect();
    },
    close() {
      stopped = true;
      if (wakeWatcher)
        clearInterval(wakeWatcher);
      if (reconnectTimer)
        clearTimeout(reconnectTimer);
      clearSocketTimers();
      closeAllStreams();
      if (socket)
        forceKillSocket(socket);
      socket = null;
      onState?.("disconnected");
    }
  };
}
export {
  connectHostToHub,
  formatHubPairingUri,
  relayOrigin
};
