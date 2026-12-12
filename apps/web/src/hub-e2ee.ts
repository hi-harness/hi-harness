import {
  generateIdentity,
  computeIdentityId,
  createClientHello,
  finishClientHandshake,
  openEnvelope,
  openPairingAck,
  ReplayWindow,
  sealEnvelope,
  sealPairingRequest,
} from './crypto.ts';

import { deviceProfile, rememberName } from './device-info.ts';
import { createHubRelayChannel } from './channel.ts';
import { parseHubPairingUri, type HubPairingInvite } from './pairing.ts';
export { parseHubPairingUri };
type SyncEvent = { type: string; conversationIds?: string[]; cursor?: string; code?: string };
type SyncSocket = { ping(): void; close(): void };
type Receiver = { message(event: SyncEvent): void; error(err: Error): void; close(): void };
import type { Frame, Identity, Session } from './crypto.ts';
import type { WireChannel } from './channel.ts';
export type RawResponse = {
  status: number;
  headers: Record<string, string>;
  bodyBase64?: string;
  bodyText?: string;
};
type Request = {
  raw?: boolean;
  bodyBase64?: string;
  responseType?: 'base64' | 'text';
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
};
interface ClientOptions {
  hostId: string;
  hostSignPublic: string;
  deviceIdentity: Identity;
  channel: WireChannel;
}

/**
 * Pair a new device with a Runtime Host over any WireChannel (Direct or Zero-Knowledge Hub).
 * The pairCode and device identity are sealed under the host's pinned X25519 public key.
 */
export async function pairDevice({
  hostId,
  hostSignPublic,
  hostDhPublic,
  pairCode,
  deviceIdentity,
  deviceName = 'Unknown Device',
  deviceModel,
  channel,
  signal,
}: ClientOptions & {
  hostDhPublic: string;
  pairCode: string;
  deviceName?: string;
  deviceModel?: string;
  signal?: AbortSignal;
}) {
  if ((await computeIdentityId(hostSignPublic)) !== hostId) throw new Error('host_id_mismatch');
  const { envelope, ephPrivateKey } = await sealPairingRequest({
    hostId,
    hostDhPublic,
    pairCode,
    deviceIdentity,
    deviceName,
    ...(deviceModel ? { deviceModel } : {}),
  });
  const response = await channel.exchange(
    envelope,
    AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
  );
  if (response.type !== 'pair_ack') throw new Error('invalid_pairing_ack');
  const ack = await openPairingAck({
    hostId,
    hostSignPublic,
    hostDhPublic,
    ephPrivateKey,
    ephPub: envelope.ephPub,
    envelope: response,
  });
  if (ack.deviceId !== deviceIdentity.id) throw new Error('device_id_mismatch');
  if (!ack.ok) {
    throw new Error(ack.error ?? 'pairing_rejected');
  }
  return {
    hostId,
    hostSignPublic,
    hostDhPublic,
    deviceId: deviceIdentity.id,
  };
}

/**
 * Create an E2EE SecureTransport implementing @hi-harness/client-sdk's ChatTransport and SyncTransport.
 * RPC and live sync use independent ephemeral sessions.
 */
export async function createSecureTransport({
  hostId,
  hostSignPublic,
  deviceIdentity,
  channel,
  rekeyEvery = 10000,
}: ClientOptions & { rekeyEvery?: number }) {
  type RpcSession = Session & { seq: number; replay: ReplayWindow };
  let session: RpcSession | undefined;
  let handshaking: Promise<RpcSession> | undefined;
  let closed = false;
  const activeStreams = new Set<SyncSocket>();
  const controller = new AbortController();
  async function handshake() {
    if (closed) throw new Error('transport_closed');
    return (handshaking ??= (async () => {
      const { message, state } = await createClientHello({ deviceIdentity, hostId });
      const serverHello = await channel.exchange(
        message,
        AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      );
      if (serverHello.type !== 'server_hello') throw new Error('invalid_server_hello');
      const established = await finishClientHandshake({
        hostId,
        hostSignPublic,
        deviceIdentity,
        clientState: state,
        serverHello,
      });
      if (closed) throw new Error('transport_closed');
      return (session = { ...established, seq: 0, replay: new ReplayWindow() });
    })().finally(() => {
      handshaking = undefined;
    }));
  }
  await handshake();
  async function rpc(input: Request, signal = controller.signal, retry = true): Promise<unknown> {
    if (closed) throw new Error('transport_closed');
    // Keep in-flight responses tied to their original key and replay window across rekeys.
    const current = session && session.seq < rekeyEvery ? session : await handshake();
    const seq = ++current.seq;
    const envelope = await sealEnvelope({
      key: current.keys.c2sKey,
      type: 'rpc_req',
      sessionId: current.sessionId,
      hostId,
      deviceId: deviceIdentity.id,
      direction: 'c2s',
      seq,
      payload: input,
    });
    let response: Frame;
    try {
      response = await channel.exchange(
        envelope,
        AbortSignal.any([signal, AbortSignal.timeout(45000)]),
      );
    } catch (error) {
      if ((error as { status?: number })?.status === 401 && session === current)
        session = undefined;
      if (retry && input.method === 'GET' && (error as { status?: number })?.status === 401) {
        return rpc(input, signal, false);
      }
      throw error;
    }
    if (response.type !== 'rpc_res') throw new Error('invalid_rpc_response');
    const res = (await openEnvelope({
      key: current.keys.s2cKey,
      envelope: response,
      expectedType: 'rpc_res',
      expectedSessionId: current.sessionId,
      expectedHostId: hostId,
      expectedDeviceId: deviceIdentity.id,
      expectedDirection: 's2c',
      replayWindow: current.replay,
    })) as { ok: boolean; status: number; body: unknown; error?: string; requestSeq?: number };
    if (res.requestSeq !== undefined && res.requestSeq !== seq)
      throw new Error('response_mismatch');
    if (!res.ok)
      throw Object.assign(new Error(res.error ?? 'gateway_http_' + res.status), {
        status: res.status,
      });
    return res.body;
  }
  /** @hi-harness/client-sdk SyncTransport implementation over E2EE stream frames. */
  const sync = (agentId: string, cursor: string | undefined, receiver: Receiver) => {
    if (closed) throw new Error('transport_closed');
    let streamClosed = false;
    let streamSessionId = '';
    let streamKeys: Session['keys'] | undefined;
    let streamSendSeq = 0;
    const streamReplay = new ReplayWindow(1); // Strict monotonic on ordered sync stream
    let clientState: Awaited<ReturnType<typeof createClientHello>>['state'] | undefined;

    function fail(err: unknown) {
      if (streamClosed) return;
      handle.close();
      receiver.error(err instanceof Error ? err : new Error('sync_failed'));
      receiver.close();
    }
    let sendQueue = Promise.resolve();
    const sendEncrypted = (payload: unknown) => {
      sendQueue = sendQueue
        .then(async () => {
          if (streamClosed || !streamKeys) return;
          const seq = ++streamSendSeq;
          const env = await sealEnvelope({
            key: streamKeys.c2sKey,
            type: 'sync_frame',
            sessionId: streamSessionId,
            hostId,
            deviceId: deviceIdentity.id,
            direction: 'c2s',
            seq,
            payload,
          });
          if (!streamClosed) rawStream.send(env);
        })
        .catch(fail);
      return sendQueue;
    };

    let recvQueue = Promise.resolve();
    const handleStreamFrame = async (frame: Frame) => {
      if (streamClosed) return;
      try {
        if (clientState && !streamKeys && frame?.type === 'server_hello') {
          const established = await finishClientHandshake({
            hostId,
            hostSignPublic,
            deviceIdentity,
            clientState,
            serverHello: frame,
          });
          clientState = undefined;
          streamSessionId = established.sessionId;
          streamKeys = established.keys;
          await sendEncrypted({
            type: 'auth',
            ...(agentId ? { agentId } : {}),
            mode: 'invalidate',
            ...(cursor ? { cursor } : {}),
          });
          return;
        }
        if (!streamKeys && frame.type === 'error') {
          receiver.message({
            type: 'error',
            code: frame.code === 'untrusted_device' ? 'device_revoked' : 'unauthenticated',
          });
          handle.close();
          receiver.close();
          return;
        }
        if (!streamKeys || frame.type !== 'sync_frame') throw new Error('sync_auth_failed');
        const event = await openEnvelope({
          key: streamKeys.s2cKey,
          envelope: frame,
          expectedType: 'sync_frame',
          expectedSessionId: streamSessionId,
          expectedHostId: hostId,
          expectedDeviceId: deviceIdentity.id,
          expectedDirection: 's2c',
          replayWindow: streamReplay,
        });
        if (!streamClosed) receiver.message(event as SyncEvent);
      } catch (err) {
        fail(err);
      }
    };

    const rawStream = channel.openStream({
      async onOpen() {
        try {
          const hello = await createClientHello({ deviceIdentity, hostId });
          clientState = hello.state;
          if (!streamClosed) rawStream.send(hello.message);
        } catch (err) {
          fail(err);
        }
      },
      onFrame(frame) {
        recvQueue = recvQueue.then(() => handleStreamFrame(frame));
      },
      onError(err) {
        fail(err);
      },
      onClose() {
        void recvQueue.then(() => {
          if (!streamClosed) {
            streamClosed = true;
            activeStreams.delete(handle);
            receiver.close();
          }
        });
      },
    });

    const handle = {
      ping() {
        void sendEncrypted({ type: 'ping' });
      },
      close() {
        if (streamClosed) return;
        streamClosed = true;
        activeStreams.delete(handle);
        rawStream.close();
      },
    };
    activeStreams.add(handle);
    return handle;
  };

  const subscriptions = new Set<() => void>();
  function subscribe(
    agentId: string,
    receive: (event: SyncEvent) => void,
    state: (status: 'connected' | 'connecting' | 'reconnecting' | 'unauthorized') => void,
  ) {
    let stopped = false,
      attempts = 0,
      cursor: string | undefined,
      socket: SyncSocket | undefined;
    let retryTimer: ReturnType<typeof setTimeout>, heartbeat: ReturnType<typeof setInterval>;
    function resume() {
      if (stopped || closed || globalThis.document?.hidden) return;
      if (!socket) {
        clearTimeout(retryTimer);
        start();
      } else checkHeartbeat();
    }
    let checkHeartbeat = () => {};
    function stop() {
      globalThis.window?.removeEventListener('online', resume);
      globalThis.document?.removeEventListener('visibilitychange', resume);
      stopped = true;
      clearTimeout(retryTimer);
      clearInterval(heartbeat);
      socket?.close();
      subscriptions.delete(stop);
    }
    function retry() {
      clearInterval(heartbeat);
      if (stopped || closed) return;
      socket = undefined;
      clearTimeout(retryTimer);
      state('reconnecting');
      retryTimer = setTimeout(start, Math.min(30000, 500 * 2 ** attempts++));
    }
    function start() {
      if (stopped || closed) return;
      let last = Date.now(),
        ready = false;
      try {
        socket = sync(agentId, cursor, {
          message(event) {
            if (stopped) return;
            if (event.type === 'error') {
              if (
                ['device_revoked', 'unauthenticated', 'unauthorized'].includes(event.code ?? '')
              ) {
                stop();
                state('unauthorized');
              } else {
                cursor = undefined;
                socket?.close();
                retry();
              }
              return;
            }
            last = Date.now();
            if (!ready) {
              ready = true;
              attempts = 0;
              state('connected');
            }
            if (event.cursor) cursor = event.cursor;
            if (event.type !== 'pong') receive(event);
          },
          error() {
            /* close schedules one retry */
          },
          close: retry,
        });
        checkHeartbeat = () => {
          if (Date.now() - last >= (ready ? 30000 : 15000)) {
            socket?.close();
            retry();
          } else socket?.ping();
        };
        heartbeat = setInterval(checkHeartbeat, 15000);
      } catch {
        retry();
      }
    }
    globalThis.window?.addEventListener('online', resume);
    globalThis.document?.addEventListener('visibilitychange', resume);
    subscriptions.add(stop);
    state('connecting');
    start();
    return stop;
  }
  return {
    requestRaw(input: Request, signal?: AbortSignal) {
      return rpc(
        { ...input, raw: true },
        signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      ) as Promise<RawResponse>;
    },
    request<T>(path: string, body?: unknown, agentId?: string) {
      return rpc({
        path,
        method: body === undefined ? 'GET' : 'POST',
        body,
        ...(agentId ? { headers: { 'X-Agent-Id': agentId } } : {}),
      }) as Promise<T>;
    },
    subscribe,
    close() {
      closed = true;
      controller.abort();
      session = undefined;
      for (const stop of subscriptions) stop();
      for (const socket of activeStreams) socket.close();
    },
  };
}

export type Host = Pick<
  HubPairingInvite,
  'hostName' | 'hostId' | 'relayUrl' | 'directUrl' | 'hostSignPublic'
> & {
  identity: Identity;
};
function options(host: Host) {
  const { hostId, hostSignPublic, identity, relayUrl } = host;
  return {
    hostId,
    hostSignPublic,
    deviceIdentity: identity,
    channel: createHubRelayChannel({
      hostId,
      deviceId: identity.id,
      relayUrl,
      directUrl: host.directUrl,
      allowInsecureLoopbackHttp: true,
    }),
  };
}

export async function pair(uri: string, name?: string): Promise<Host> {
  const invite = parseHubPairingUri(uri);
  const { hostName, hostId, relayUrl, hostSignPublic } = invite;
  const profile = deviceProfile(name);
  const host = {
    hostName,
    hostId,
    relayUrl,
    directUrl: invite.directUrl,
    hostSignPublic,
    identity: await generateIdentity(),
  };
  await pairDevice({
    ...options(host),
    ...profile,
    hostDhPublic: invite.hostDhPublic,
    pairCode: invite.pairCode,
  });
  rememberName(profile.deviceName);
  return host;
}

export async function connect(host: Host) {
  if ((await computeIdentityId(host.hostSignPublic)) !== host.hostId)
    throw new Error('host_id_mismatch');
  return createSecureTransport(options(host));
}
export type Hub = Awaited<ReturnType<typeof connect>>;
