import type { Frame } from './crypto.ts';
import { relayOrigin, type RelayPolicy } from './pairing.ts';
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
  exchange(envelope: Frame, signal?: AbortSignal): Promise<Frame>;
  openStream(handlers: StreamHandlers): WireStream;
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
  const route = directUrl ? 'e2ee' : 'relay';
  const wrap = (envelope: Frame) =>
    JSON.stringify(directUrl ? envelope : { targetHostId: hostId, deviceId, envelope });
  if (directUrl !== undefined && (relayUrl !== undefined || !directUrl.startsWith('https://')))
    throw new Error('invalid_direct_origin');
  const normalized = relayOrigin(directUrl ?? relayUrl ?? '', directUrl ? {} : policy).replace(
    /^ws/,
    'http',
  );
  const wsBase = normalized.replace(/^http/, 'ws');
  return {
    kind: directUrl ? 'direct' : 'hub_relay',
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
        `${wsBase}/v1/${route}/stream${directUrl ? '' : '?' + qs.toString()}`,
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
        if (!closed) onError?.(new Error('WebSocket error'));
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
