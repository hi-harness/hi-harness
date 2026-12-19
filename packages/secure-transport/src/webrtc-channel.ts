import { randomBytes, toBase64Url, type Frame } from './crypto.js';
import type { StreamHandlers, WireChannel, WireStream } from './wire-channel.js';
import { createDataChannelMux, type MuxPacket } from './webrtc-mux.js';
import type { RtcDataChannelAdapter, RtcPeerAdapter } from './webrtc-types.js';

export interface WebRtcP2pWireChannel extends WireChannel {
  readonly kind: 'p2p-webrtc';
  readonly closed: boolean;
  ping(timeoutMs?: number): Promise<void>;
  close(): void;
}

const DEFAULT_RPC_TIMEOUT_MS = 25_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const MAX_CLIENT_INFLIGHT_RPCS = 64;
const MAX_CLIENT_STREAMS = 16;

function makeId(): string {
  return toBase64Url(randomBytes(12));
}

/**
 * Pure, key-agnostic WebRTC DataChannel WireChannel.
 * Carries opaque E2EE Frames over an already-opened RTCDataChannel with priority chunking,
 * keepalive liveness supervision, and clean teardown (never emits status 401 on transport drops).
 */
export function createWebRtcP2pChannel({
  peer,
  dataChannel,
  keepaliveMs = DEFAULT_KEEPALIVE_MS,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  onDrop,
}: {
  peer: RtcPeerAdapter;
  dataChannel: RtcDataChannelAdapter;
  keepaliveMs?: number;
  rpcTimeoutMs?: number;
  onDrop?: (reason?: Error) => void;
}): WebRtcP2pWireChannel {
  const pendingRpcs = new Map<
    string,
    {
      resolve: (frame: Frame) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      cleanupAbort?: () => void;
    }
  >();
  const streams = new Map<string, StreamHandlers>();
  const pendingPings = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();

  let closed = false;
  let lastActivityAt = Date.now();
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  function drop(reason?: Error) {
    if (closed) return;
    closed = true;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    const err = reason ?? new Error('p2p_disconnected');
    for (const [reqId, pending] of pendingRpcs) {
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      pendingRpcs.delete(reqId);
      pending.reject(err);
    }
    for (const [ts, pending] of pendingPings) {
      pendingPings.delete(ts);
      pending.reject(err);
    }
    const closingStreams = [...streams.values()];
    streams.clear();
    for (const st of closingStreams) {
      try {
        st.onClose();
      } catch {}
    }
    mux.close();
    try {
      peer.close();
    } catch {}
    onDrop?.(reason);
  }

  const mux = createDataChannelMux(dataChannel, {
    onActivity() {
      lastActivityAt = Date.now();
    },
    onPacket(packet: MuxPacket) {
      if (closed) return;
      if (packet.kind === 'ping') {
        void mux.sendPacket({ kind: 'pong', ts: packet.ts }).catch(() => {});
        return;
      }
      if (packet.kind === 'pong') {
        const pingWaiter = pendingPings.get(packet.ts);
        if (pingWaiter) {
          pendingPings.delete(packet.ts);
          pingWaiter.resolve();
        }
        return;
      }
      if (packet.kind === 'rpc_res' && typeof packet.reqId === 'string') {
        const pending = pendingRpcs.get(packet.reqId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pending.cleanupAbort?.();
        pendingRpcs.delete(packet.reqId);
        if (packet.status >= 200 && packet.status < 300) {
          pending.resolve(packet.envelope);
        } else {
          const body = packet.envelope as { error?: string } | null;
          const code = body?.error ?? 'p2p_http_' + packet.status;
          pending.reject(Object.assign(new Error(code), { status: packet.status, code }));
        }
        return;
      }
      if (packet.kind === 'stream_frame' && typeof packet.streamId === 'string') {
        const st = streams.get(packet.streamId);
        if (st) st.onFrame(packet.envelope);
        return;
      }
      if (packet.kind === 'stream_close' && typeof packet.streamId === 'string') {
        const st = streams.get(packet.streamId);
        if (st) {
          streams.delete(packet.streamId);
          st.onClose();
        }
      }
    },
    onClose(reason) {
      drop(reason);
    },
  });

  peer.onConnectionStateChange((state) => {
    if (state === 'failed' || state === 'closed') {
      drop(new Error('p2p_connection_' + state));
    }
  });

  if (keepaliveMs > 0) {
    keepaliveTimer = setInterval(() => {
      if (closed) return;
      const idleMs = Date.now() - lastActivityAt;
      if (idleMs >= keepaliveMs * 2) {
        drop(new Error('p2p_keepalive_timeout'));
        return;
      }
      if (idleMs >= keepaliveMs - 1000) {
        void mux.sendPacket({ kind: 'ping', ts: Date.now() }).catch(() => {
          drop(new Error('p2p_ping_failed'));
        });
      }
    }, keepaliveMs);
    (keepaliveTimer as unknown as { unref?: () => void }).unref?.();
  }

  async function ping(timeoutMs = 3000): Promise<void> {
    if (closed || dataChannel.readyState !== 'open') throw new Error('p2p_disconnected');
    let ts = Date.now();
    while (pendingPings.has(ts)) ts++;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingPings.delete(ts);
        reject(new Error('p2p_ping_timeout'));
      }, timeoutMs);
      pendingPings.set(ts, {
        resolve() {
          clearTimeout(timer);
          resolve();
        },
        reject(err) {
          clearTimeout(timer);
          reject(err);
        },
      });
      void mux.sendPacket({ kind: 'ping', ts }).catch((err) => {
        clearTimeout(timer);
        pendingPings.delete(ts);
        reject(err instanceof Error ? err : new Error('p2p_ping_failed'));
      });
    });
  }

  return {
    kind: 'p2p-webrtc',
    get closed() {
      return closed;
    },
    ping,
    exchange(envelope, signal) {
      if (closed || dataChannel.readyState !== 'open') {
        return Promise.reject(new Error('p2p_disconnected'));
      }
      if (signal?.aborted) {
        return Promise.reject(new Error('Request aborted'));
      }
      if (pendingRpcs.size >= MAX_CLIENT_INFLIGHT_RPCS) {
        return Promise.reject(new Error('p2p_rpc_limit'));
      }
      const reqId = makeId();
      return new Promise<Frame>((resolve, reject) => {
        const timer = setTimeout(() => {
          const entry = pendingRpcs.get(reqId);
          if (!entry) return;
          pendingRpcs.delete(reqId);
          entry.cleanupAbort?.();
          reject(new Error('p2p_rpc_timeout'));
        }, rpcTimeoutMs);
        const onAbort = () => {
          const entry = pendingRpcs.get(reqId);
          if (!entry) return;
          clearTimeout(entry.timer);
          pendingRpcs.delete(reqId);
          reject(new Error('Request aborted'));
        };
        signal?.addEventListener('abort', onAbort);
        const cleanupAbort = () => signal?.removeEventListener('abort', onAbort);
        pendingRpcs.set(reqId, { resolve, reject, timer, cleanupAbort });

        void mux.sendPacket({ kind: 'rpc_req', reqId, envelope }).catch((err) => {
          const entry = pendingRpcs.get(reqId);
          if (!entry) return;
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
          pendingRpcs.delete(reqId);
          reject(err instanceof Error ? err : new Error('p2p_send_failed'));
        });
      });
    },
    openStream(handlers): WireStream {
      if (closed || dataChannel.readyState !== 'open' || streams.size >= MAX_CLIENT_STREAMS) {
        queueMicrotask(() => {
          handlers.onError(new Error('p2p_disconnected'));
          handlers.onClose();
        });
        return { send() {}, close() {} };
      }
      const streamId = makeId();
      let streamClosed = false;
      streams.set(streamId, {
        onOpen: handlers.onOpen,
        onFrame: handlers.onFrame,
        onError: handlers.onError,
        onClose() {
          if (streamClosed) return;
          streamClosed = true;
          handlers.onClose();
        },
      });
      void mux
        .sendPacket({ kind: 'stream_open', streamId })
        .then(() => {
          if (!streamClosed && !closed) handlers.onOpen();
        })
        .catch((err) => {
          if (!streamClosed) {
            streamClosed = true;
            streams.delete(streamId);
            handlers.onError(err instanceof Error ? err : new Error('p2p_stream_open_failed'));
            handlers.onClose();
          }
        });
      return {
        send(envelope) {
          if (streamClosed || closed) return;
          void mux.sendPacket({ kind: 'stream_frame', streamId, envelope }).catch((err) => {
            if (!streamClosed) {
              streamClosed = true;
              streams.delete(streamId);
              handlers.onError(err instanceof Error ? err : new Error('p2p_stream_send_failed'));
              handlers.onClose();
            }
          });
        },
        close() {
          if (streamClosed) return;
          streamClosed = true;
          if (streams.delete(streamId) && !closed) {
            void mux.sendPacket({ kind: 'stream_close', streamId }).catch(() => {});
          }
        },
      };
    },
    close() {
      drop();
    },
  };
}
