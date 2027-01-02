export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function channelFor(projectId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) throw new Error('Invalid project');
  return 'private-' + projectId + '_triggers';
}

export function buildPusherUrl(cluster: string, key: string, wsOrigin?: string) {
  if (
    !/^[a-z0-9-]+$/i.test(cluster) ||
    !/^[A-Za-z0-9._-]+$/.test(key) ||
    key === '.' ||
    key === '..'
  )
    throw new Error('Invalid Pusher credentials');
  const origin = wsOrigin ?? 'wss://ws-' + cluster + '.pusher.com';
  return (
    origin + '/app/' + key + '?protocol=7&client=hi-harness-composio&version=0.1.0&flash=false'
  );
}

export function parsePusherFrame(raw: string) {
  try {
    const frame: unknown = JSON.parse(raw);
    if (
      !isRecord(frame) ||
      typeof frame.event !== 'string' ||
      !frame.event ||
      (frame.channel !== undefined && typeof frame.channel !== 'string')
    )
      return null;
    let data: unknown = frame.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        // Pusher control frames such as pusher:pong may carry an empty string data field.
      }
    }
    return { event: frame.event, channel: frame.channel, data };
  } catch {
    return null;
  }
}

export function isSubscriptionAck(
  frame: NonNullable<ReturnType<typeof parsePusherFrame>>,
  channel: string,
) {
  return frame.event === 'pusher_internal:subscription_succeeded' && frame.channel === channel;
}

export function parseConnectionEstablished(data: unknown) {
  if (!isRecord(data) || typeof data.socket_id !== 'string' || !data.socket_id.trim()) return null;
  const seconds = data.activity_timeout;
  return {
    socketId: data.socket_id,
    activityTimeoutMs:
      typeof seconds === 'number' && seconds > 0 && Number.isFinite(seconds * 1000)
        ? seconds * 1000
        : 120_000,
  };
}

export function classifyPusherError(data: unknown) {
  const code =
    isRecord(data) && typeof data.code === 'number' && Number.isInteger(data.code) ? data.code : 0;
  if (code === 4004) return { reason: 'pusher_quota_exceeded', policy: 'quota' } as const;
  if (code === 4001 || code === 4009)
    return { reason: 'pusher_unauthorized', policy: 'permanent' } as const;
  if (code >= 4000 && code < 4100)
    return { reason: 'pusher_protocol_error', policy: 'permanent' } as const;
  if (code >= 4100 && code < 4200)
    return { reason: 'pusher_over_capacity', policy: 'transient' } as const;
  if (code >= 4200 && code < 4300)
    return { reason: 'pusher_reconnect', policy: 'reconnect' } as const;
  return { reason: 'pusher_error', policy: 'transient' } as const;
}

interface PartialMessage {
  chunks: Map<number, string>;
  bytes: number;
  started: number;
  finalIndex?: number;
}

const encoder = new TextEncoder();
const messageLimit = 2 * 1024 * 1024;

export class ChunkAssembler {
  private readonly messages = new Map<string, PartialMessage>();
  private buffered = 0;

  constructor(private readonly nowMono = () => performance.now()) {}

  clear() {
    this.messages.clear();
    this.buffered = 0;
  }

  private remove(id: string) {
    this.buffered -= this.messages.get(id)?.bytes ?? 0;
    this.messages.delete(id);
  }

  evictExpired() {
    const now = this.nowMono();
    for (const [id, message] of this.messages) if (now - message.started >= 60_000) this.remove(id);
  }

  // Undefined means pending. A malformed message discards only its own partial data.
  add(input: unknown): unknown {
    this.evictExpired();
    if (!isRecord(input) || typeof input.id !== 'string' || !input.id || input.id.length > 512)
      throw new Error('Invalid chunk ID');
    const { id, index, chunk, final } = input;
    try {
      if (
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= 512 ||
        typeof chunk !== 'string' ||
        (final !== undefined && typeof final !== 'boolean')
      )
        throw new Error('Invalid chunk');
      let message = this.messages.get(id);
      if (!message) {
        if (this.messages.size >= 32) throw new Error('Too many partial messages');
        message = { chunks: new Map(), bytes: 0, started: this.nowMono() };
        this.messages.set(id, message);
      }
      if (final) {
        if (message.finalIndex !== undefined && message.finalIndex !== index)
          throw new Error('Conflicting final chunk');
        for (const existing of message.chunks.keys())
          if (existing > index) throw new Error('Chunk past final index');
        message.finalIndex = index;
      }
      if (message.finalIndex !== undefined && index > message.finalIndex)
        throw new Error('Chunk past final index');
      const previous = message.chunks.get(index);
      if (previous !== undefined) {
        if (previous !== chunk) throw new Error('Conflicting chunk');
      } else {
        if (chunk.length > messageLimit) throw new Error('Oversized chunk');
        const size = encoder.encode(chunk).byteLength;
        if (message.bytes + size > messageLimit || this.buffered + size > 8 * 1024 * 1024)
          throw new Error('Chunk buffer full');
        message.chunks.set(index, chunk);
        message.bytes += size;
        this.buffered += size;
      }
      if (message.finalIndex === undefined || message.chunks.size < message.finalIndex + 1) return;
      const parts: string[] = [];
      for (let i = 0; i <= message.finalIndex; i++) {
        const part = message.chunks.get(i);
        if (part === undefined) throw new Error('Missing chunk');
        parts.push(part);
      }
      this.remove(id);
      return JSON.parse(parts.join(''));
    } catch (error) {
      this.remove(id);
      throw error;
    }
  }
}

export type RealtimeState =
  | 'credentials'
  | 'connecting'
  | 'authorizing'
  | 'subscribing'
  | 'subscribed'
  | 'probing'
  | 'closing'
  | 'closed';
export type FailurePolicy = 'transient' | 'permanent' | 'reconnect' | 'quota';
export interface Failure {
  phase:
    | 'credentials'
    | 'socket_connect'
    | 'channel_auth'
    | 'subscription_ack'
    | 'heartbeat'
    | 'socket_close'
    | 'lifecycle'
    | 'active_refresh'
    | 'account_lookup'
    | 'publish';
  reason:
    | ReturnType<typeof classifyPusherError>['reason']
    | 'timeout'
    | 'response_timeout'
    | 'rate_limited'
    | 'unauthorized'
    | 'insufficient_scope'
    | 'heartbeat_timeout'
    | 'probe_timeout'
    | 'socket_closed'
    | 'worker_error'
    | 'cancel_stuck'
    | 'listener_state_lost'
    | 'invalid_payload'
    | 'publish_failed'
    | 'unavailable';
  policy: FailurePolicy;
  retryAfterMs?: number;
}

export interface WorkerOptions {
  generation: number;
  expectedProjectId: string;
  headers: Record<string, string>;
  apiBaseUrl: string;
  wsOrigin?: string;
  timeouts?: {
    credentialsTimeoutMs?: number;
    connectTimeoutMs?: number;
    authTimeoutMs?: number;
    subscribeTimeoutMs?: number;
    maxActivityTimeoutMs?: number;
    pongTimeoutMs?: number;
    probeTimeoutMs?: number;
    startupTimeoutMs?: number;
    gracefulCloseMs?: number;
    cancelStuckMs?: number;
  };
}

export type WorkerEvent = { generation: number } & (
  | { type: 'state'; state: RealtimeState }
  | { type: 'subscribed' | 'chunk_rejected' }
  | { type: 'trigger'; payload: unknown }
  | ({ type: 'failed' } & Failure)
);
