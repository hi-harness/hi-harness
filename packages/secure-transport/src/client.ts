import {
  computeIdentityId,
  createClientHello,
  finishClientHandshake,
  openEnvelope,
  openPairingAck,
  randomBytes,
  ReplayWindow,
  sealEnvelope,
  sealPairingRequest,
  toBase64Url,
} from './crypto.js';
import {
  createSyncConnection,
  type ChatTransport,
  type SyncTransport,
  type SyncSocket,
} from '@hi-harness/client-sdk';
import type { SyncServerMessage } from '@hi-harness/contracts';
import type { Frame, DeviceIdentity, Session } from './crypto.js';
import type { WireChannel, WireStream } from './wire-channel.js';
import { createWebRtcP2pChannel, type WebRtcP2pWireChannel } from './webrtc-channel.js';
import {
  MAX_TRICKLE_CANDIDATES,
  normalizeIceServers,
  P2P_DATA_CHANNEL_LABEL,
  waitForIceGathering,
  type IceServerConfig,
  type P2pSignalRequest,
  type P2pSignalResponse,
  type RtcPeerAdapter,
  type WebRtcP2pOptions,
} from './webrtc-types.js';

export interface RawRequest {
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  bodyText?: string;
  bodyBase64?: string;
  responseType?: 'text' | 'base64';
}
export interface RawResponse {
  status: number;
  headers: Record<string, string>;
  bodyText?: string;
  bodyBase64?: string;
}
interface ClientOptions {
  hostId: string;
  hostSignPublic: string;
  deviceIdentity: DeviceIdentity;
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
  platform,
  channel,
  signal,
}: ClientOptions & {
  hostDhPublic: string;
  pairCode: string;
  deviceName?: string;
  deviceModel?: string;
  platform?: 'ios' | 'android' | 'web' | 'desktop';
  signal?: AbortSignal;
}) {
  if ((await computeIdentityId(hostSignPublic)) !== hostId) throw new Error('host_id_mismatch');
  const { envelope, ephPrivateKey } = await sealPairingRequest({
    hostId,
    hostDhPublic,
    pairCode,
    deviceIdentity,
    deviceName,
    ...(platform ? { platform } : {}),
    ...(deviceModel ? { deviceModel } : {}),
  });
  const response = await channel.exchange(envelope, signal);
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
 * Works identically over Direct LAN channels, untrusted Hub relay channels, and WebRTC P2P DataChannels.
 */
export async function createSecureTransport({
  hostId,
  hostSignPublic,
  deviceIdentity,
  channel,
  rekeyEvery = 10000,
  agentId,
  syncMode,
  p2p,
  allowInsecureLoopbackHttp,
}: ClientOptions & {
  rekeyEvery?: number;
  agentId?: string;
  syncMode?: 'invalidate';
  p2p?: WebRtcP2pOptions;
  allowInsecureLoopbackHttp?: boolean;
}) {
  type RpcSession = Session & { seq: number; replay: ReplayWindow };
  let session: RpcSession | undefined;
  let handshaking: Promise<RpcSession> | undefined;
  let closed = false;
  const activeStreams = new Set<SyncSocket>();
  const streamUpgraders = new Set<(target: WebRtcP2pWireChannel) => void>();
  const channelListeners = new Set<(kind: string) => void>();
  const controller = new AbortController();

  const peerFactory = p2p?.enabled === false ? undefined : p2p?.peerFactory;
  const p2pEnabled = Boolean(peerFactory) && p2p?.enabled !== false;
  const iceGatherTimeoutMs = p2p?.iceGatherTimeoutMs ?? 2500;
  const p2pConnectTimeoutMs = p2p?.connectTimeoutMs ?? 10_000;
  const p2pRetryDelayMs = p2p?.retryDelayMs ?? 30_000;
  const p2pMaxRetryDelayMs = p2p?.maxRetryDelayMs ?? 120_000;
  const p2pKeepaliveMs = p2p?.keepaliveMs ?? 15_000;

  let p2pChannel: WebRtcP2pWireChannel | undefined;
  let p2pUpgradePromise: Promise<boolean> | undefined;
  let p2pUpgradeAbort: AbortController | undefined;
  let p2pRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let p2pRetryAttempt = 0;
  let p2pDisabledByHost = false;

  function currentChannelKind(): string {
    return p2pChannel && !p2pChannel.closed ? p2pChannel.kind : channel.kind;
  }

  function emitChannelChange() {
    const kind = currentChannelKind();
    for (const listener of [...channelListeners]) {
      try {
        listener(kind);
      } catch {}
    }
  }

  function clearP2pRetry() {
    if (p2pRetryTimer) {
      clearTimeout(p2pRetryTimer);
      p2pRetryTimer = null;
    }
  }

  function cancelPendingUpgrade() {
    p2pUpgradeAbort?.abort();
    p2pUpgradeAbort = undefined;
  }

  function demoteP2p(target?: WebRtcP2pWireChannel, scheduleRetry = true) {
    if (target && p2pChannel !== target) return;
    const prev = p2pChannel;
    if (!prev) return;
    p2pChannel = undefined;
    try {
      prev.close();
    } catch {}
    emitChannelChange();
    if (
      scheduleRetry &&
      !closed &&
      p2pEnabled &&
      !p2pDisabledByHost &&
      channel.kind === 'hub_relay'
    ) {
      scheduleP2pRetry();
    }
  }

  function scheduleP2pRetry() {
    if (closed || !p2pEnabled || p2pDisabledByHost || p2pChannel || p2pUpgradePromise) return;
    if (channel.kind !== 'hub_relay') return;
    clearP2pRetry();
    const delay = Math.min(p2pRetryDelayMs * 2 ** Math.min(p2pRetryAttempt, 4), p2pMaxRetryDelayMs);
    p2pRetryAttempt++;
    p2pRetryTimer = setTimeout(() => {
      p2pRetryTimer = null;
      if (!closed && channel.kind === 'hub_relay') void upgradeP2p();
    }, delay);
    (p2pRetryTimer as unknown as { unref?: () => void }).unref?.();
  }

  async function resolveP2pIceServers(): Promise<readonly IceServerConfig[]> {
    const policy = { allowInsecureLoopbackHttp: allowInsecureLoopbackHttp === true };
    if (p2p?.iceServers !== undefined) {
      return normalizeIceServers(p2p.iceServers, policy, { strict: false });
    }
    if (p2p?.resolveIceServers) {
      try {
        return normalizeIceServers(await p2p.resolveIceServers(), policy, { strict: false });
      } catch {
        return [];
      }
    }
    return [];
  }

  async function handshake() {
    if (closed) throw new Error('transport_closed');
    return (handshaking ??= (async () => {
      const { message, state } = await createClientHello({ deviceIdentity, hostId });
      const serverHello = await channel.exchange(message, controller.signal);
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

  /**
   * Send an E2EE-authenticated P2P signaling message strictly over the underlying Hub channel,
   * sharing `current.seq` and `current.replay` with `rpc()` so AES-GCM nonces are never reused.
   */
  async function sendP2pSignal(
    payload: P2pSignalRequest,
    signal: AbortSignal,
    allowRehandshake = true,
  ): Promise<P2pSignalResponse> {
    if (closed) throw new Error('transport_closed');
    if (signal.aborted) throw new Error('p2p_aborted');
    const current = session && session.seq < rekeyEvery ? session : await handshake();
    const seq = ++current.seq;
    const envelope = await sealEnvelope({
      key: current.keys.c2sKey,
      type: 'p2p_signal',
      sessionId: current.sessionId,
      hostId,
      deviceId: deviceIdentity.id,
      direction: 'c2s',
      seq,
      payload,
    });
    let response: Frame;
    try {
      response = await channel.exchange(envelope, signal);
    } catch (error) {
      const { status, code } = (error ?? {}) as { status?: number; code?: string };
      if (allowRehandshake && !signal.aborted && status === 401 && code === 'session_unknown') {
        if (session === current) await handshake();
        return sendP2pSignal(payload, signal, false);
      }
      throw error;
    }
    if (response.type !== 'p2p_signal') throw new Error('invalid_p2p_signal_response');
    const res = (await openEnvelope({
      key: current.keys.s2cKey,
      envelope: response,
      expectedType: 'p2p_signal',
      expectedSessionId: current.sessionId,
      expectedHostId: hostId,
      expectedDeviceId: deviceIdentity.id,
      expectedDirection: 's2c',
      replayWindow: current.replay,
    })) as P2pSignalResponse;
    if (res.requestSeq !== seq) throw new Error('response_mismatch');
    if (res.peerId !== undefined && res.peerId !== payload.peerId) {
      throw new Error('peer_id_mismatch');
    }
    return res;
  }

  async function upgradeP2p(): Promise<boolean> {
    if (closed || !p2pEnabled || !peerFactory || p2pDisabledByHost) return false;
    if (channel.kind !== 'hub_relay') return false;
    if (p2pChannel && !p2pChannel.closed) return true;
    if (p2pUpgradePromise) return p2pUpgradePromise;

    clearP2pRetry();
    const attemptAbort = new AbortController();
    p2pUpgradeAbort = attemptAbort;
    const onTransportClose = () => attemptAbort.abort();
    controller.signal.addEventListener('abort', onTransportClose);

    const run = (async (): Promise<boolean> => {
      let peer: RtcPeerAdapter | undefined;
      let promoted = false;
      const peerId = toBase64Url(randomBytes(12));
      let offerSent = false;

      try {
        const iceServers = await resolveP2pIceServers();
        if (attemptAbort.signal.aborted || closed || channel.kind !== 'hub_relay') return false;

        peer = await peerFactory({ iceServers });
        if (attemptAbort.signal.aborted || closed || channel.kind !== 'hub_relay') {
          peer.close();
          return false;
        }

        const dc = peer.createDataChannel(P2P_DATA_CHANNEL_LABEL, { ordered: true });
        let dcOpened = dc.readyState === 'open';
        const dcOpenPromise = new Promise<void>((resolve, reject) => {
          if (dcOpened) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            cleanup();
            reject(new Error('p2p_connect_timeout'));
          }, p2pConnectTimeoutMs);
          (timer as unknown as { unref?: () => void }).unref?.();
          const onAbort = () => {
            cleanup();
            reject(new Error('p2p_aborted'));
          };
          const cleanup = () => {
            clearTimeout(timer);
            attemptAbort.signal.removeEventListener('abort', onAbort);
          };
          attemptAbort.signal.addEventListener('abort', onAbort);
          dc.onOpen(() => {
            dcOpened = true;
            cleanup();
            resolve();
          });
          dc.onClose(() => {
            if (!dcOpened) {
              cleanup();
              reject(new Error('p2p_datachannel_closed'));
            }
          });
          dc.onError((err) => {
            if (!dcOpened) {
              cleanup();
              reject(err);
            }
          });
          peer!.onConnectionStateChange((state) => {
            if (!dcOpened && (state === 'failed' || state === 'closed')) {
              cleanup();
              reject(new Error('p2p_connection_' + state));
            }
          });
        });
        // Prevent unhandled rejection if offer/answer fails before awaiting dcOpenPromise.
        dcOpenPromise.catch(() => {});

        const offer = await peer.createOffer();
        const gatherPromise = waitForIceGathering(peer, iceGatherTimeoutMs, attemptAbort.signal);
        await peer.setLocalDescription(offer);
        const gathered = await gatherPromise;
        if (attemptAbort.signal.aborted || closed || channel.kind !== 'hub_relay') return false;

        // Allocate E2EE signaling sequence ONLY after local ICE gathering completes.
        const offerSdp = peer.localDescription?.sdp || offer.sdp;
        offerSent = true;
        const answerRes = await sendP2pSignal(
          {
            action: 'offer',
            peerId,
            sdp: offerSdp,
            ...(gathered.length ? { candidates: gathered } : {}),
          },
          attemptAbort.signal,
        );

        if (!answerRes.ok || answerRes.action !== 'answer') {
          if (!answerRes.ok && answerRes.error === 'p2p_disabled') {
            p2pDisabledByHost = true;
          }
          return false;
        }
        if (attemptAbort.signal.aborted || closed || channel.kind !== 'hub_relay') return false;

        // Forward any late trickle candidates while ICE is still connecting.
        let trickleSent = 0;
        peer.onIceCandidate((candidate) => {
          if (
            dcOpened ||
            attemptAbort.signal.aborted ||
            closed ||
            !candidate?.candidate ||
            trickleSent >= MAX_TRICKLE_CANDIDATES
          )
            return;
          trickleSent++;
          void sendP2pSignal({ action: 'candidate', peerId, candidate }, attemptAbort.signal)
            .then(async (ack) => {
              if (ack.ok && ack.action === 'candidate_ack' && ack.candidates && peer) {
                for (const c of ack.candidates) {
                  await peer.addIceCandidate(c).catch(() => {});
                }
              }
            })
            .catch(() => {});
        });

        await peer.setRemoteDescription({ type: 'answer', sdp: answerRes.sdp });
        if (answerRes.candidates) {
          for (const c of answerRes.candidates) {
            if (attemptAbort.signal.aborted) break;
            await peer.addIceCandidate(c).catch(() => {});
          }
        }

        await dcOpenPromise;
        if (attemptAbort.signal.aborted || closed || channel.kind !== 'hub_relay') return false;

        const candidateChannel = createWebRtcP2pChannel({
          peer,
          dataChannel: dc,
          keepaliveMs: p2pKeepaliveMs,
          onDrop() {
            demoteP2p(candidateChannel, true);
          },
        });

        try {
          await candidateChannel.ping(Math.min(3000, p2pConnectTimeoutMs));
        } catch {
          candidateChannel.close();
          return false;
        }

        if (
          attemptAbort.signal.aborted ||
          closed ||
          channel.kind !== 'hub_relay' ||
          candidateChannel.closed
        ) {
          candidateChannel.close();
          return false;
        }

        promoted = true;
        p2pChannel = candidateChannel;
        p2pRetryAttempt = 0;
        emitChannelChange();
        for (const upgradeStream of [...streamUpgraders]) {
          try {
            upgradeStream(candidateChannel);
          } catch {}
        }
        return true;
      } catch {
        return false;
      } finally {
        controller.signal.removeEventListener('abort', onTransportClose);
        if (p2pUpgradeAbort === attemptAbort) p2pUpgradeAbort = undefined;
        if (!promoted) {
          if (peer) {
            try {
              peer.close();
            } catch {}
          }
          if (offerSent && !closed && !controller.signal.aborted) {
            const closeAbort = new AbortController();
            const timer = setTimeout(() => closeAbort.abort(), 2000);
            (timer as unknown as { unref?: () => void }).unref?.();
            void sendP2pSignal({ action: 'close', peerId }, closeAbort.signal)
              .catch(() => {})
              .finally(() => clearTimeout(timer));
          }
          if (!closed && !p2pDisabledByHost && channel.kind === 'hub_relay') {
            scheduleP2pRetry();
          }
        }
      }
    })();

    const tracked: Promise<boolean> = run.finally(() => {
      if (p2pUpgradePromise === tracked) p2pUpgradePromise = undefined;
    });
    p2pUpgradePromise = tracked;
    return tracked;
  }

  const unsubscribeActive = channel.onActiveChange?.((kind) => {
    if (closed) return;
    if (kind === 'hub_relay') {
      p2pDisabledByHost = false;
      p2pRetryAttempt = 0;
      emitChannelChange();
      if (p2pEnabled) void upgradeP2p();
    } else {
      clearP2pRetry();
      cancelPendingUpgrade();
      demoteP2p(undefined, false);
      emitChannelChange();
    }
  });

  await handshake();
  if (p2pEnabled && channel.kind === 'hub_relay') {
    // Non-blocking background NAT traversal upgrade: Hub traffic starts immediately.
    void upgradeP2p();
  }

  async function rpc(
    input: RawRequest & { body?: unknown; raw?: boolean },
    signal = controller.signal,
    retry = true,
    allowP2pFallback = true,
  ): Promise<unknown> {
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
    const usedP2p = p2pChannel && !p2pChannel.closed ? p2pChannel : undefined;
    const transport = usedP2p ?? channel;
    let response: Frame;
    try {
      response = await transport.exchange(envelope, signal);
    } catch (error) {
      const { status, code } = (error ?? {}) as { status?: number; code?: string };
      if (usedP2p && !signal.aborted && (!status || status === 408 || status >= 500)) {
        demoteP2p(usedP2p, true);
        if (allowP2pFallback && input.method === 'GET') {
          return rpc(input, signal, retry, false);
        }
        throw error;
      }
      const expired = status === 401 && code === 'session_unknown';
      const unavailable = channel.multiple && (!status || status === 408 || status >= 500);
      if (retry && !signal.aborted && input.method === 'GET' && (expired || unavailable)) {
        if (session === current) await handshake();
        return rpc(input, signal, false, allowP2pFallback);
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
  const connections = new Set<ReturnType<typeof createSyncConnection>>();
  function forAgent(agentId?: string) {
    const sync: SyncTransport = (cursor, receiver) => {
      if (closed) throw new Error('transport_closed');
      let streamClosed = false;
      let waitingForPong = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let lastCursor: string | undefined = cursor;
      let deliveredReady = false;

      interface StreamLeg {
        channel: WireChannel;
        rawStream: WireStream;
        sessionId: string;
        keys: Session['keys'] | undefined;
        sendSeq: number;
        replay: ReplayWindow;
        clientState: Awaited<ReturnType<typeof createClientHello>>['state'] | undefined;
        sendQueue: Promise<void>;
        recvQueue: Promise<void>;
        detached: boolean;
      }

      let activeLeg!: StreamLeg;
      let shadowCleanup: (() => void) | null = null;

      function updateCursor(message: SyncServerMessage) {
        const candidate = (message as { cursor?: unknown }).cursor;
        if (typeof candidate === 'string' && candidate) lastCursor = candidate;
      }

      function fail(err: unknown) {
        if (streamClosed) return;
        handle.close();
        receiver.error(err instanceof Error ? err : new Error('sync_failed'));
        receiver.close();
      }

      const sendEncryptedOnLeg = (leg: StreamLeg, payload: unknown) => {
        leg.sendQueue = leg.sendQueue
          .then(async () => {
            if (streamClosed || leg.detached || !leg.keys) return;
            const seq = ++leg.sendSeq;
            const env = await sealEnvelope({
              key: leg.keys.c2sKey,
              type: 'sync_frame',
              sessionId: leg.sessionId,
              hostId,
              deviceId: deviceIdentity.id,
              direction: 'c2s',
              seq,
              payload,
            });
            if (!streamClosed && !leg.detached) leg.rawStream.send(env);
          })
          .catch((err) => {
            if (leg === activeLeg && !leg.detached) fail(err);
          });
        return leg.sendQueue;
      };

      const handleActiveLegFrame = async (leg: StreamLeg, frame: Frame) => {
        if (streamClosed || leg.detached || leg !== activeLeg) return;
        try {
          if (leg.clientState && !leg.keys && frame?.type === 'server_hello') {
            const established = await finishClientHandshake({
              hostId,
              hostSignPublic,
              deviceIdentity,
              clientState: leg.clientState,
              serverHello: frame,
            });
            if (streamClosed || leg.detached || leg !== activeLeg) return;
            leg.clientState = undefined;
            leg.sessionId = established.sessionId;
            leg.keys = established.keys;
            await sendEncryptedOnLeg(leg, {
              type: 'auth',
              ...(agentId ? { agentId } : {}),
              ...(syncMode ? { mode: syncMode } : {}),
              ...(lastCursor ? { cursor: lastCursor } : {}),
            });
            return;
          }
          if (!leg.keys && frame.type === 'error') {
            receiver.message({
              type: 'error',
              code: frame.code === 'untrusted_device' ? 'device_revoked' : 'unauthenticated',
              message: 'Sync authentication failed',
              requestId: deviceIdentity.id,
            });
            handle.close();
            receiver.close();
            return;
          }
          if (!leg.keys || frame.type !== 'sync_frame') throw new Error('sync_auth_failed');
          const event = await openEnvelope({
            key: leg.keys.s2cKey,
            envelope: frame,
            expectedType: 'sync_frame',
            expectedSessionId: leg.sessionId,
            expectedHostId: hostId,
            expectedDeviceId: deviceIdentity.id,
            expectedDirection: 's2c',
            replayWindow: leg.replay,
          });
          if (streamClosed || leg.detached || leg !== activeLeg) return;
          const message = event as SyncServerMessage;
          updateCursor(message);
          if (message.type === 'pong') waitingForPong = false;
          if (message.type === 'ready') deliveredReady = true;
          receiver.message(message);
        } catch (err) {
          if (leg === activeLeg && !leg.detached) fail(err);
        }
      };

      const initialChannel: WireChannel = p2pChannel && !p2pChannel.closed ? p2pChannel : channel;
      activeLeg = {
        channel: initialChannel,
        rawStream: { send() {}, close() {} },
        sessionId: '',
        keys: undefined,
        sendSeq: 0,
        replay: new ReplayWindow(1), // Strict monotonic on ordered sync stream
        clientState: undefined,
        sendQueue: Promise.resolve(),
        recvQueue: Promise.resolve(),
        detached: false,
      };
      const firstLeg = activeLeg;
      firstLeg.rawStream = initialChannel.openStream({
        async onOpen() {
          if (streamClosed || firstLeg.detached) return;
          try {
            const hello = await createClientHello({ deviceIdentity, hostId });
            firstLeg.clientState = hello.state;
            if (!streamClosed && !firstLeg.detached) firstLeg.rawStream.send(hello.message);
          } catch (err) {
            if (firstLeg === activeLeg && !firstLeg.detached) fail(err);
          }
        },
        onFrame(frame) {
          firstLeg.recvQueue = firstLeg.recvQueue.then(() => handleActiveLegFrame(firstLeg, frame));
        },
        onError(err) {
          if (firstLeg === activeLeg && !firstLeg.detached) fail(err);
        },
        onClose() {
          void firstLeg.recvQueue.then(() => {
            if (!streamClosed && !firstLeg.detached && firstLeg === activeLeg) {
              streamClosed = true;
              clearInterval(heartbeat);
              shadowCleanup?.();
              shadowCleanup = null;
              activeStreams.delete(handle);
              streamUpgraders.delete(upgradeToP2p);
              receiver.close();
            }
          });
        },
      });

      /**
       * Make-before-break handoff: open a shadow stream on the newly promoted P2P channel,
       * authenticate with `lastCursor`, and atomically swap once the first post-auth
       * SyncServerMessage arrives (suppressing duplicate `ready` and old Hub `onClose`).
       */
      function upgradeToP2p(targetChannel: WebRtcP2pWireChannel) {
        if (streamClosed || targetChannel.closed || activeLeg.channel === targetChannel) return;
        shadowCleanup?.();
        let swapped = false;
        let shadowAborted = false;

        const shadowLeg: StreamLeg = {
          channel: targetChannel,
          rawStream: { send() {}, close() {} },
          sessionId: '',
          keys: undefined,
          sendSeq: 0,
          replay: new ReplayWindow(1),
          clientState: undefined,
          sendQueue: Promise.resolve(),
          recvQueue: Promise.resolve(),
          detached: false,
        };

        const abortShadow = () => {
          if (swapped || shadowAborted) return;
          shadowAborted = true;
          shadowLeg.detached = true;
          if (shadowCleanup === abortShadow) shadowCleanup = null;
          try {
            shadowLeg.rawStream.close();
          } catch {}
        };
        shadowCleanup = abortShadow;

        const handleShadowFrame = async (frame: Frame) => {
          if (streamClosed || shadowLeg.detached) return;
          if (swapped) {
            await handleActiveLegFrame(shadowLeg, frame);
            return;
          }
          if (shadowAborted || targetChannel.closed || p2pChannel !== targetChannel) {
            abortShadow();
            return;
          }
          try {
            if (shadowLeg.clientState && !shadowLeg.keys && frame?.type === 'server_hello') {
              const established = await finishClientHandshake({
                hostId,
                hostSignPublic,
                deviceIdentity,
                clientState: shadowLeg.clientState,
                serverHello: frame,
              });
              if (streamClosed || shadowAborted || targetChannel.closed) {
                abortShadow();
                return;
              }
              shadowLeg.clientState = undefined;
              shadowLeg.sessionId = established.sessionId;
              shadowLeg.keys = established.keys;
              await sendEncryptedOnLeg(shadowLeg, {
                type: 'auth',
                ...(agentId ? { agentId } : {}),
                ...(syncMode ? { mode: syncMode } : {}),
                ...(lastCursor ? { cursor: lastCursor } : {}),
              });
              return;
            }
            if (!shadowLeg.keys || frame.type !== 'sync_frame') {
              abortShadow();
              return;
            }
            const event = await openEnvelope({
              key: shadowLeg.keys.s2cKey,
              envelope: frame,
              expectedType: 'sync_frame',
              expectedSessionId: shadowLeg.sessionId,
              expectedHostId: hostId,
              expectedDeviceId: deviceIdentity.id,
              expectedDirection: 's2c',
              replayWindow: shadowLeg.replay,
            });
            if (
              streamClosed ||
              shadowAborted ||
              targetChannel.closed ||
              p2pChannel !== targetChannel
            ) {
              abortShadow();
              return;
            }
            const message = event as SyncServerMessage;
            // Atomic make-before-break swap on first valid post-auth SyncServerMessage.
            swapped = true;
            if (shadowCleanup === abortShadow) shadowCleanup = null;
            const previousLeg = activeLeg;
            previousLeg.detached = true;
            activeLeg = shadowLeg;
            waitingForPong = false;
            try {
              previousLeg.rawStream.close();
            } catch {}

            updateCursor(message);
            if (message.type === 'pong') waitingForPong = false;
            if (message.type === 'ready') {
              if (deliveredReady) return;
              deliveredReady = true;
            }
            receiver.message(message);
          } catch {
            abortShadow();
          }
        };

        shadowLeg.rawStream = targetChannel.openStream({
          async onOpen() {
            if (streamClosed || shadowAborted || shadowLeg.detached) return;
            try {
              const hello = await createClientHello({ deviceIdentity, hostId });
              shadowLeg.clientState = hello.state;
              if (!streamClosed && !shadowAborted && !shadowLeg.detached) {
                shadowLeg.rawStream.send(hello.message);
              }
            } catch {
              abortShadow();
            }
          },
          onFrame(frame) {
            shadowLeg.recvQueue = shadowLeg.recvQueue.then(() => handleShadowFrame(frame));
          },
          onError(err) {
            if (swapped && shadowLeg === activeLeg && !shadowLeg.detached) fail(err);
            else abortShadow();
          },
          onClose() {
            void shadowLeg.recvQueue.then(() => {
              if (!swapped) {
                abortShadow();
                return;
              }
              if (!streamClosed && !shadowLeg.detached && shadowLeg === activeLeg) {
                streamClosed = true;
                clearInterval(heartbeat);
                shadowCleanup?.();
                shadowCleanup = null;
                activeStreams.delete(handle);
                streamUpgraders.delete(upgradeToP2p);
                receiver.close();
              }
            });
          },
        });
      }

      const handle = {
        ping() {
          void sendEncryptedOnLeg(activeLeg, { type: 'ping' });
        },
        close() {
          if (streamClosed) return;
          streamClosed = true;
          clearInterval(heartbeat);
          shadowCleanup?.();
          shadowCleanup = null;
          activeLeg.detached = true;
          activeStreams.delete(handle);
          streamUpgraders.delete(upgradeToP2p);
          activeLeg.rawStream.close();
        },
      };
      heartbeat = setInterval(() => {
        if (!activeLeg.keys || waitingForPong) return fail(new Error('sync_timeout'));
        waitingForPong = true;
        handle.ping();
      }, 15000);
      activeStreams.add(handle);
      streamUpgraders.add(upgradeToP2p);
      return handle;
    };

    const chat: ChatTransport = {
      request: (path, method = 'GET', body) =>
        rpc({ path, method, body, ...(agentId ? { headers: { 'X-Agent-Id': agentId } } : {}) }),
      connect(options) {
        if (closed) throw new Error('transport_closed');
        const connection = createSyncConnection(sync, {
          ...options,
          onState(state) {
            if (state === 'disconnected') connections.delete(connection);
            options.onState(state);
          },
        });
        connections.add(connection);
        return connection;
      },
    };
    return { chat, sync };
  }
  const { chat, sync } = forAgent(agentId);
  return {
    hostId,
    deviceId: deviceIdentity.id,
    forAgent,
    async requestRaw(input: RawRequest, signal?: AbortSignal): Promise<RawResponse> {
      if (!signal) return rpc({ ...input, raw: true }) as Promise<RawResponse>;
      const request = new AbortController();
      const abort = () => request.abort();
      if (signal.aborted) abort();
      signal.addEventListener('abort', abort);
      controller.signal.addEventListener('abort', abort);
      try {
        return (await rpc({ ...input, raw: true }, request.signal)) as RawResponse;
      } finally {
        signal.removeEventListener('abort', abort);
        controller.signal.removeEventListener('abort', abort);
      }
    },
    get sessionId() {
      return session?.sessionId ?? null;
    },
    get channelKind() {
      return currentChannelKind();
    },
    onChannelChange(listener: (kind: string) => void) {
      channelListeners.add(listener);
      return () => {
        channelListeners.delete(listener);
      };
    },
    upgradeP2p,
    chat,
    sync,
    async rekey() {
      await handshake();
    },
    close() {
      closed = true;
      session = undefined;
      unsubscribeActive?.();
      clearP2pRetry();
      cancelPendingUpgrade();
      demoteP2p(undefined, false);
      controller.abort();
      for (const connection of connections) connection.close();
      connections.clear();
      for (const s of [...activeStreams]) s.close();
      activeStreams.clear();
      streamUpgraders.clear();
      channelListeners.clear();
    },
  };
}
