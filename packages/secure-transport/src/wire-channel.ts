import type { Frame } from './crypto.js';
import { relayOrigin, type RelayPolicy } from './pairing.js';
export interface StreamHandlers {
  onOpen(): void;
  onClose(): void;
  onFrame(frame: Frame): void;
  onError(error: Error): void;
}
export interface WireStream {
  send(frame: Frame): void;
  close(): void;
}
export interface WireChannel {
  readonly kind: string;
  readonly multiple?: boolean;
  exchange(envelope: Frame, signal?: AbortSignal): Promise<Frame>;
  openStream(handlers: StreamHandlers): WireStream;
  onActiveChange?(listener: (kind: string, index: number) => void): () => void;
}
export function createHubRelayChannel({
  relayUrl,
  directUrl,
  hostId,
  deviceId,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  ...policy
}: RelayPolicy & {
  relayUrl?: string;
  directUrl?: string;
  hostId: string;
  deviceId: string;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
}): WireChannel {
  const isDirect = Boolean(directUrl);
  const route = isDirect ? 'e2ee' : 'relay';
  const wrap = (envelope: Frame) =>
    JSON.stringify(isDirect ? envelope : { targetHostId: hostId, deviceId, envelope });
  if (directUrl !== undefined && (relayUrl !== undefined || !directUrl.startsWith('https://')))
    throw new Error('invalid_direct_origin');
  const normalized = relayOrigin(directUrl ?? relayUrl ?? '', policy).replace(/^ws/, 'http');
  const wsBase = normalized.replace(/^http/, 'ws');
  return {
    kind: isDirect ? 'direct' : 'hub_relay',
    async exchange(envelope, signal) {
      const response = await fetchImpl(`${normalized}/v1/${route}/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: wrap(envelope),
        redirect: 'error',
        credentials: 'omit',
        signal: signal ?? null,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const code = body.error ?? body.envelope?.error ?? 'relay_http_' + response.status;
        throw Object.assign(new Error(code), { status: response.status, code });
      }
      return body.envelope ?? body;
    },

    openStream({ onFrame, onOpen, onClose, onError }) {
      const qs = new URLSearchParams({ role: 'client', hostId, deviceId });
      const socket = new WebSocketImpl(
        `${wsBase}/v1/${route}/stream${isDirect ? '' : '?' + qs.toString()}`,
      );
      let closed = false;
      socket.onopen = () => {
        if (!closed) onOpen?.();
      };
      socket.onmessage = (event) => {
        if (closed) return;
        try {
          const text = typeof event.data === 'string' ? event.data : String(event.data);
          const packet = JSON.parse(text);
          onFrame(packet.envelope ?? packet);
        } catch (err) {
          onError?.(err instanceof Error ? err : new Error('invalid_frame'));
        }
      };
      socket.onerror = () => {
        if (!closed)
          onError?.(new Error(isDirect ? 'Direct WebSocket error' : 'Relay WebSocket error'));
      };
      socket.onclose = () => {
        if (!closed) {
          closed = true;
          onClose?.();
        }
      };
      return {
        send(envelope) {
          if (!closed && socket.readyState === 1) {
            socket.send(wrap(envelope));
          }
        },
        close() {
          if (closed) return;
          closed = true;
          try {
            socket.close();
          } catch {}
        },
      };
    },
  };
}

/**
 * Select a path during handshake or stream setup. Only a caller that knows the
 * operation can decide whether to repeat it after losing a response.
 */
export function createAutoChannel(
  channels: readonly WireChannel[],
): WireChannel & { readonly activeIndex: number } {
  if (channels.length === 0) {
    throw new Error('createAutoChannel requires at least one channel');
  }
  let activeIndex = 0;
  const listeners = new Set<(kind: string, index: number) => void>();

  function setActiveIndex(nextIndex: number) {
    if (activeIndex === nextIndex) return;
    activeIndex = nextIndex;
    const kind = channels[activeIndex]!.kind;
    for (const listener of [...listeners]) {
      try {
        listener(kind, activeIndex);
      } catch {}
    }
  }

  return {
    get activeIndex() {
      return activeIndex;
    },
    get multiple() {
      return channels.length > 1;
    },
    get kind() {
      return channels[activeIndex]!.kind;
    },
    onActiveChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async exchange(envelope, signal) {
      let lastError;
      const start = activeIndex;
      for (let offset = 0; offset < channels.length; offset++) {
        const idx = (start + offset) % channels.length;
        if (signal?.aborted) throw new Error('Request aborted');
        // Bound each attempt so an unreachable LAN address cannot stall the Hub fallback.
        const attempt = new AbortController();
        const abort = () => attempt.abort();
        signal?.addEventListener('abort', abort);
        const timeout = setTimeout(abort, envelope.type === 'client_hello' ? 8000 : 60000);
        try {
          const result = await channels[idx]!.exchange(envelope, attempt.signal);
          if (envelope.type === 'client_hello') setActiveIndex(idx);
          return result;
        } catch (err) {
          lastError = err;
          // The encrypted RPC may contain a write that already completed. Pairing is single-use.
          if (envelope.type !== 'client_hello') throw err;
          // Do not mask application/auth rejections (401/403/429) as transport outages.
          const status = (err as { status?: number } | null)?.status;
          if (signal?.aborted || (status && status >= 400 && status < 500 && status !== 408)) {
            throw err;
          }
        } finally {
          clearTimeout(timeout);
          signal?.removeEventListener('abort', abort);
        }
      }
      throw lastError;
    },

    openStream(handlers) {
      let currentStream: WireStream | undefined;
      let stopped = false;
      let opened = false;
      let attemptOffset = 0;

      const tryConnect = () => {
        if (stopped) return;
        const idx = (activeIndex + attemptOffset) % channels.length;
        let failedBeforeOpen = false;
        currentStream = channels[idx]!.openStream({
          onOpen() {
            opened = true;
            setActiveIndex(idx);
            handlers.onOpen?.();
          },
          onFrame: handlers.onFrame,
          onError(err) {
            if (!opened && attemptOffset + 1 < channels.length) {
              failedBeforeOpen = true;
              currentStream?.close();
              attemptOffset++;
              tryConnect();
              return;
            }
            handlers.onError?.(err instanceof Error ? err : new Error('invalid_frame'));
          },
          onClose() {
            if (failedBeforeOpen || stopped) return;
            if (!opened && attemptOffset + 1 < channels.length) {
              attemptOffset++;
              tryConnect();
              return;
            }
            handlers.onClose?.();
          },
        });
      };

      tryConnect();
      return {
        send(envelope) {
          currentStream?.send(envelope);
        },
        close() {
          stopped = true;
          currentStream?.close();
        },
      };
    },
  };
}

export async function probeHost(
  { hostId, directUrl, relayUrl }: { hostId: string; directUrl?: string; relayUrl?: string },
  signal?: AbortSignal,
): Promise<'online' | 'offline' | 'disconnected'> {
  try {
    const base = relayOrigin(directUrl ?? relayUrl ?? '', {
      allowInsecureLoopbackHttp: !directUrl,
    }).replace(/^ws/, 'http');
    const path = directUrl
      ? '/v1/e2ee/rpc'
      : '/v1/relay/host-status?hostId=' + encodeURIComponent(hostId);
    const response = await fetch(base + path, {
      // The restricted Direct Gateway does not expose its host health endpoint.
      method: directUrl ? 'OPTIONS' : 'GET',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) return 'disconnected';
    if (directUrl) return 'online';
    const result = await response.json();
    if (!result.ok || (result.hostId && result.hostId !== hostId)) return 'disconnected';
    return result.online === true ? 'online' : 'offline';
  } catch {
    return 'disconnected';
  }
}
