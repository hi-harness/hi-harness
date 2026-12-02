import type { SyncServerMessage } from '@hh/contracts';

export type SyncState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
export interface SyncOptions {
  cursor?: string;
  reconnect?: boolean;
  /** The cursor advances only after this callback succeeds. */
  onEvent(event: SyncServerMessage): void | Promise<void>;
  onState(state: SyncState): void;
  onError?(error: Error): void;
}
export interface SyncConnection {
  close(): void;
  ping(): void;
  cursor(): string | undefined;
}
export interface SyncSocket {
  close(): void;
  ping(): void;
}
export interface SyncReceiver {
  message(event: SyncServerMessage): void;
  close(): void;
  error(error: Error): void;
}
/** The transport owns credentials and sends the auth frame before delivering events. */
export type SyncTransport = (cursor: string | undefined, receiver: SyncReceiver) => SyncSocket;

export function createSyncConnection(
  transport: SyncTransport,
  options: SyncOptions,
): SyncConnection {
  let cursor = options.cursor;
  let socket: SyncSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let generation = 0;
  let retry = 0;
  function open() {
    if (stopped) return;
    const version = ++generation;
    let retired = false;
    let failed = false;
    let pending = Promise.resolve();
    let queued = 0;
    const current = () => !stopped && version === generation;
    options.onState(retry ? 'reconnecting' : 'connecting');
    const disconnect = () => {
      if (retired || version !== generation) return;
      retired = true;
      socket?.close();
      // Drain frames received before close, including errors and async consumers.
      void pending.finally(() => {
        if (version !== generation) return;
        if (stopped || options.reconnect === false) {
          options.onState('disconnected');
          return;
        }
        options.onState('reconnecting');
        timer = setTimeout(open, Math.min(500 * 2 ** retry++, 5000));
      });
    };
    const receiver: SyncReceiver = {
      message(event) {
        if (!current() || retired || failed) return;
        if (++queued > 1000) {
          failed = true;
          options.onError?.(new Error('Sync consumer is too slow'));
          disconnect();
          return;
        }
        pending = pending.then(async () => {
          queued--;
          if (!current() || failed) return;
          try {
            await options.onEvent(event);
            if (!current()) return;
            if (event.type === 'ready') {
              retry = 0;
              options.onState('connected');
            }
            if (event.type === 'snapshot') cursor = event.snapshot.cursor;
            if (event.type === 'change') cursor = event.change.cursor;
            if (event.type === 'invalidate') cursor = event.cursor;
            if (event.type === 'caught_up') cursor = event.cursor;
            if (event.type === 'error') {
              if (event.code === 'cursor_expired') cursor = undefined;
              else if (!['unavailable', 'internal_error'].includes(event.code)) stopped = true;
              options.onError?.(new Error(event.code + ': ' + event.message));
              disconnect();
            }
          } catch (error) {
            failed = true;
            options.onError?.(error instanceof Error ? error : new Error('Sync consumer failed'));
            disconnect();
          }
        });
      },
      close: disconnect,
      error(error) {
        if (!current() || retired) return;
        options.onError?.(error);
        disconnect();
      },
    };
    try {
      socket = transport(cursor, receiver);
    } catch (error) {
      receiver.error(error instanceof Error ? error : new Error('Sync connection failed'));
    }
  }
  open();
  return {
    close() {
      if (stopped && !socket) return;
      stopped = true;
      generation++;
      clearTimeout(timer);
      socket?.close();
      socket = undefined;
      options.onState('disconnected');
    },
    ping: () => socket?.ping(),
    cursor: () => cursor,
  };
}

/** Browser WebSocket transport; native shells may provide the same protocol via a bridge. */
export function webSocketTransport(
  url: string,
  identity: { token?: string; agentId?: string },
): SyncTransport {
  const auth = { ...identity };
  return (cursor, receiver) => {
    const socket = new WebSocket(url);
    socket.onopen = () =>
      socket.send(JSON.stringify({ type: 'auth', ...auth, ...(cursor ? { cursor } : {}) }));
    socket.onmessage = (message) => {
      try {
        receiver.message(JSON.parse(String(message.data)) as SyncServerMessage);
      } catch {
        receiver.error(new Error('Invalid sync message'));
      }
    };
    socket.onerror = () => receiver.error(new Error('WebSocket connection failed'));
    socket.onclose = () => receiver.close();
    return {
      close() {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close();
      },
      ping() {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }));
      },
    };
  };
}
