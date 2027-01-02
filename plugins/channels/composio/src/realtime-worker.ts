import { parentPort, workerData } from 'node:worker_threads';
import { parseRetryAfterMs, systemClock } from './retry.js';
import {
  buildPusherUrl,
  channelFor,
  ChunkAssembler,
  classifyPusherError,
  isRecord,
  isSubscriptionAck,
  parseConnectionEstablished,
  parsePusherFrame,
  type Failure,
  type RealtimeState,
  type WorkerOptions,
  type WorkerEvent,
} from './realtime-protocol.js';

const port = parentPort!;
const {
  generation,
  expectedProjectId,
  headers,
  apiBaseUrl,
  wsOrigin,
  timeouts = {},
}: WorkerOptions = workerData;
const abort = new AbortController();
const { signal } = abort;
const chunks = new ChunkAssembler();
let state: RealtimeState = 'credentials';
let socket: WebSocket | undefined;
let channel: string;
let activityMs: number;
let timer: ReturnType<typeof setTimeout>;
let expiry: ReturnType<typeof setInterval> | undefined;

function post(message: WorkerEvent) {
  port.postMessage(message);
}

function enter(next: RealtimeState, ms: number, expired: () => void) {
  clearTimeout(timer);
  state = next;
  timer = setTimeout(expired, ms);
  post({ type: 'state', generation, state });
}

function finish(failure?: Failure) {
  if (signal.aborted) return;
  state = 'closing';
  if (failure) post({ type: 'failed', generation, ...failure });
  abort.abort();
  clearTimeout(timer);
  clearInterval(expiry);
  chunks.clear();
  if (socket) {
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      // Closing a connecting or already closed socket must not throw during teardown.
    }
  }
  state = 'closed';
  port.close();
  process.exitCode = 0;
}

function fail(
  phase: Failure['phase'],
  reason: Failure['reason'],
  policy: Failure['policy'] = 'transient',
) {
  finish({ phase, reason, policy });
}

async function request(phase: 'credentials' | 'channel_auth', body?: string) {
  const credentials = phase === 'credentials';
  let reading = false;
  enter(
    credentials ? 'credentials' : 'authorizing',
    (credentials ? timeouts.credentialsTimeoutMs : timeouts.authTimeoutMs) ?? 15_000,
    () => fail(phase, reading ? 'response_timeout' : 'timeout'),
  );
  try {
    const response = await fetch(
      apiBaseUrl + '/api/v3/internal/sdk/realtime/' + (credentials ? 'credentials' : 'auth'),
      {
        signal,
        redirect: 'error',
        ...(body === undefined
          ? { headers }
          : {
              method: 'POST',
              body,
              headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
            }),
      },
    );
    if (!response.ok) {
      const { status } = response;
      void response.body?.cancel().catch(() => {});
      if (status === 401 || status === 403)
        return fail(phase, status === 401 ? 'unauthorized' : 'insufficient_scope', 'permanent');
      const retryAfterMs = parseRetryAfterMs(status, response.headers, systemClock.nowWall());
      return finish({
        phase,
        reason: status === 429 ? 'rate_limited' : 'unavailable',
        policy: 'transient',
        ...(retryAfterMs ? { retryAfterMs } : {}),
      });
    }
    reading = true;
    const stream = response.body?.pipeThrough(new TransformStream(), { signal });
    const result: unknown = await new Response(stream).json();
    if (!isRecord(result)) return fail(phase, 'invalid_payload');
    return result;
  } catch {
    fail(phase, reading ? 'invalid_payload' : 'unavailable');
  }
}

function send(event: string, data: Record<string, unknown> = {}) {
  try {
    if (socket?.readyState !== WebSocket.OPEN) return fail('socket_close', 'socket_closed');
    socket.send(JSON.stringify({ event, data }));
  } catch {
    fail('socket_close', 'socket_closed');
  }
}

async function authorize(socketId: string) {
  const result = await request(
    'channel_auth',
    new URLSearchParams({ socket_id: socketId, channel_name: channel }).toString(),
  );
  if (!result || signal.aborted) return;
  const { auth, channel_data } = result;
  if (
    typeof auth !== 'string' ||
    !auth ||
    (channel_data !== undefined && typeof channel_data !== 'string')
  )
    return fail('channel_auth', 'invalid_payload');
  enter('subscribing', timeouts.subscribeTimeoutMs ?? 15_000, () =>
    fail('subscription_ack', 'timeout'),
  );
  send('pusher:subscribe', { channel, auth, channel_data });
}

function idle() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = setTimeout(
      () => fail('heartbeat', 'heartbeat_timeout'),
      timeouts.pongTimeoutMs ?? 10_000,
    );
    send('pusher:ping');
  }, activityMs);
}

function receive(raw: unknown) {
  if (signal.aborted || typeof raw !== 'string') return;
  const frame = parsePusherFrame(raw);
  if (!frame) return;
  const { event, data } = frame;
  if (event === 'pusher:error' || event === 'pusher:subscription_error') {
    return finish({
      phase: state === 'subscribing' ? 'subscription_ack' : 'socket_close',
      ...classifyPusherError(data),
    });
  }
  if (event === 'pusher:ping') send('pusher:pong');
  if (signal.aborted) return;
  if (state === 'connecting' && event === 'pusher:connection_established') {
    const info = parseConnectionEstablished(data);
    if (!info) return fail('socket_connect', 'invalid_payload');
    activityMs = Math.min(info.activityTimeoutMs, timeouts.maxActivityTimeoutMs ?? 60_000);
    void authorize(info.socketId);
    return;
  }
  if (state === 'subscribing' && isSubscriptionAck(frame, channel)) {
    state = 'subscribed';
    post({ type: 'subscribed', generation });
    expiry = setInterval(() => chunks.evictExpired(), 60_000).unref();
  }
  if (state === 'probing' && event === 'pusher:pong') {
    state = 'subscribed';
    post({ type: 'state', generation, state });
  }
  if (state === 'subscribed') idle();
  if ((state !== 'subscribed' && state !== 'probing') || frame.channel !== channel) return;
  if (event === 'trigger_to_client') post({ type: 'trigger', generation, payload: data });
  if (event === 'chunked-trigger_to_client') {
    try {
      const payload = chunks.add(data);
      if (payload !== undefined) post({ type: 'trigger', generation, payload });
    } catch {
      post({ type: 'chunk_rejected', generation });
    }
  }
}

async function connect() {
  const credentials = await request('credentials');
  if (!credentials || signal.aborted) return;
  const { pusher_key, project_id, pusher_cluster } = credentials;
  if (
    project_id !== expectedProjectId ||
    typeof pusher_key !== 'string' ||
    typeof pusher_cluster !== 'string'
  )
    return fail('credentials', 'invalid_payload', 'permanent');
  let url: string;
  try {
    channel = channelFor(expectedProjectId);
    url = buildPusherUrl(pusher_cluster, pusher_key, wsOrigin);
  } catch {
    return fail('credentials', 'invalid_payload', 'permanent');
  }
  enter('connecting', timeouts.connectTimeoutMs ?? 15_000, () => fail('socket_connect', 'timeout'));
  socket = new WebSocket(url);
  socket.onmessage = (message) => receive(message.data);
  socket.onerror = () =>
    fail(state === 'connecting' ? 'socket_connect' : 'socket_close', 'socket_closed');
  socket.onclose = ({ code }) => {
    if (code >= 4000 && code < 4300)
      finish({ phase: 'socket_close', ...classifyPusherError({ code }) });
    else fail('socket_close', 'socket_closed');
  };
}

port.on('message', ({ type }) => {
  if (signal.aborted) return;
  if (type === 'close') finish();
  if (type === 'probe' && state === 'subscribed') {
    enter('probing', timeouts.probeTimeoutMs ?? 6_000, () => fail('heartbeat', 'probe_timeout'));
    send('pusher:ping');
  }
});
void connect().catch(() => fail('socket_connect', 'unavailable'));
