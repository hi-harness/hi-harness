import type { Frame } from './crypto.js';
import { createDataChannelMux, type MuxPacket } from './webrtc-mux.js';
import {
  isValidIceCandidate,
  MAX_ICE_CANDIDATES,
  MAX_SDP_BYTES,
  MAX_TRICKLE_CANDIDATES,
  normalizeIceServers,
  P2P_DATA_CHANNEL_LABEL,
  waitForIceGathering,
  type IceServerConfig,
  type P2pSignalRequest,
  type P2pSignalResponse,
  type RtcDataChannelAdapter,
  type RtcIceCandidateInit,
  type RtcPeerAdapter,
  type WebRtcPeerFactory,
} from './webrtc-types.js';
import type { RelayPolicy } from './pairing.js';

export interface HostP2pBridge {
  readonly hostId: string;
  handleRpcEnvelope(envelope: Frame, clientIp?: string): Promise<{ status: number; body: unknown }>;
  attachSyncStream(options: { send(frame: Frame): void; close(): void; clientIp?: string }): {
    onFrame(frame: Frame): Promise<void>;
    close(): void;
  };
}

export interface WebRtcHostManagerOptions extends RelayPolicy {
  peerFactory: WebRtcPeerFactory;
  enabled?: boolean;
  iceServers?: readonly (string | IceServerConfig)[];
  resolveIceServers?: () => Promise<readonly IceServerConfig[]>;
  iceGatherTimeoutMs?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxPeersPerDevice?: number;
  maxTotalPeers?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_GATHER_TIMEOUT_MS = 2500;
const DEFAULT_MAX_PEERS_PER_DEVICE = 4;
const DEFAULT_MAX_TOTAL_PEERS = 64;
const MAX_STREAMS_PER_PEER = 16;
const MAX_INFLIGHT_RPCS_PER_PEER = 64;

interface ManagedHostPeer {
  peerId: string;
  deviceId: string;
  peer: RtcPeerAdapter;
  abort: AbortController;
  opened: boolean;
  closed: boolean;
  trickleCount: number;
  pendingLocalCandidates: RtcIceCandidateInit[];
  connectTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setInterval> | null;
  lastActivityAt: number;
  close(): void;
}

function isValidPeerId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

/**
 * Host-side WebRTC P2P manager integrated with SecureHost.
 *
 * Security invariants:
 * - Zero UDP sockets allocated until an authenticated, non-revoked device sends an E2EE `p2p_signal` offer.
 * - Pending peers are registered synchronously BEFORE any `await` so revocation during ICE gathering
 *   cannot leak a zombie RTCPeerConnection.
 * - Each DataChannel peer is strictly bound to `boundDeviceId`; frames claiming another deviceId,
 *   another hostId, `pair_req`, or `p2p_signal` immediately terminate the peer.
 * - Uses `'p2p:' + boundDeviceId` as `clientIp` so P2P failure tracking stays isolated from Hub/Direct buckets.
 */
export function createWebRtcHostManager(options: WebRtcHostManagerOptions) {
  let enabled = options.enabled !== false;
  let explicitIceServers: readonly IceServerConfig[] | undefined =
    options.iceServers !== undefined
      ? normalizeIceServers(options.iceServers, options, { strict: false })
      : undefined;
  let stopped = false;

  const gatherTimeoutMs = options.iceGatherTimeoutMs ?? DEFAULT_GATHER_TIMEOUT_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const maxPeersPerDevice = options.maxPeersPerDevice ?? DEFAULT_MAX_PEERS_PER_DEVICE;
  const maxTotalPeers = options.maxTotalPeers ?? DEFAULT_MAX_TOTAL_PEERS;

  const peersById = new Map<string, ManagedHostPeer>();
  const peersByDevice = new Map<string, Set<ManagedHostPeer>>();

  async function resolveIceServers(): Promise<readonly IceServerConfig[]> {
    if (explicitIceServers !== undefined) return explicitIceServers;
    if (options.resolveIceServers) {
      try {
        return normalizeIceServers(await options.resolveIceServers(), options, { strict: false });
      } catch {
        return [];
      }
    }
    return [];
  }

  function removePeer(entry: ManagedHostPeer) {
    if (peersById.get(entry.peerId) === entry) peersById.delete(entry.peerId);
    const set = peersByDevice.get(entry.deviceId);
    if (set) {
      set.delete(entry);
      if (set.size === 0) peersByDevice.delete(entry.deviceId);
    }
  }

  function disconnectDevice(deviceId: string) {
    const set = peersByDevice.get(deviceId);
    if (!set) return;
    for (const entry of [...set]) entry.close();
    peersByDevice.delete(deviceId);
  }

  function closeAll() {
    for (const entry of [...peersById.values()]) entry.close();
    peersById.clear();
    peersByDevice.clear();
  }

  function attachDataChannel(
    entry: ManagedHostPeer,
    dc: RtcDataChannelAdapter,
    bridge: HostP2pBridge,
  ) {
    if (entry.closed || dc.label !== P2P_DATA_CHANNEL_LABEL || entry.opened) {
      try {
        dc.close();
      } catch {}
      return;
    }
    entry.opened = true;
    entry.lastActivityAt = Date.now();
    if (entry.connectTimer) {
      clearTimeout(entry.connectTimer);
      entry.connectTimer = null;
    }

    const clientIp = 'p2p:' + entry.deviceId;
    const streams = new Map<string, ReturnType<HostP2pBridge['attachSyncStream']>>();
    let inflightRpcs = 0;

    const closeStreams = () => {
      const active = [...streams.values()];
      streams.clear();
      for (const st of active) st.close();
    };

    const mux = createDataChannelMux(dc, {
      onActivity() {
        entry.lastActivityAt = Date.now();
      },
      onPacket(packet: MuxPacket) {
        if (entry.closed) return;
        if (packet.kind === 'ping') {
          void mux.sendPacket({ kind: 'pong', ts: packet.ts }).catch(() => {});
          return;
        }
        if (packet.kind === 'pong') return;

        if (packet.kind === 'rpc_req' && typeof packet.reqId === 'string') {
          const env = packet.envelope;
          if (
            !env ||
            (env.type !== 'rpc_req' && env.type !== 'client_hello') ||
            env.hostId !== bridge.hostId ||
            env.deviceId !== entry.deviceId
          ) {
            entry.close();
            return;
          }
          if (inflightRpcs >= MAX_INFLIGHT_RPCS_PER_PEER) {
            void mux
              .sendPacket({
                kind: 'rpc_res',
                reqId: packet.reqId,
                status: 429,
                envelope: { type: 'error', code: 'rate_limited', message: 'Too many requests' },
              })
              .catch(() => {});
            return;
          }
          inflightRpcs++;
          void bridge
            .handleRpcEnvelope(env, clientIp)
            .then((result) => {
              if (entry.closed) return;
              return mux.sendPacket({
                kind: 'rpc_res',
                reqId: packet.reqId,
                status: result.status,
                envelope: result.body as Frame,
              });
            })
            .catch(() => {
              if (!entry.closed) entry.close();
            })
            .finally(() => {
              inflightRpcs = Math.max(0, inflightRpcs - 1);
            });
          return;
        }

        if (packet.kind === 'stream_open' && typeof packet.streamId === 'string') {
          const streamId = packet.streamId;
          if (streams.has(streamId) || streams.size >= MAX_STREAMS_PER_PEER) {
            if (streams.size >= MAX_STREAMS_PER_PEER) {
              void mux.sendPacket({ kind: 'stream_close', streamId }).catch(() => {});
            }
            return;
          }
          const attached = bridge.attachSyncStream({
            clientIp,
            send(envelope) {
              if (!entry.closed) {
                void mux.sendPacket({ kind: 'stream_frame', streamId, envelope }).catch(() => {});
              }
            },
            close() {
              if (streams.delete(streamId) && !entry.closed) {
                void mux.sendPacket({ kind: 'stream_close', streamId }).catch(() => {});
              }
            },
          });
          streams.set(streamId, attached);
          return;
        }

        if (packet.kind === 'stream_frame' && typeof packet.streamId === 'string') {
          const env = packet.envelope;
          if (
            !env ||
            (env.type !== 'client_hello' && env.type !== 'sync_frame') ||
            env.hostId !== bridge.hostId ||
            env.deviceId !== entry.deviceId
          ) {
            entry.close();
            return;
          }
          const st = streams.get(packet.streamId);
          if (st) void st.onFrame(env);
          return;
        }

        if (packet.kind === 'stream_close' && typeof packet.streamId === 'string') {
          const st = streams.get(packet.streamId);
          if (st) {
            streams.delete(packet.streamId);
            st.close();
          }
        }
      },
      onClose() {
        closeStreams();
        entry.close();
      },
    });

    const originalClose = entry.close;
    entry.close = () => {
      closeStreams();
      mux.close();
      originalClose();
    };

    if (idleTimeoutMs > 0) {
      entry.idleTimer = setInterval(
        () => {
          if (entry.closed) return;
          if (Date.now() - entry.lastActivityAt >= idleTimeoutMs) {
            entry.close();
          }
        },
        Math.max(1000, Math.floor(idleTimeoutMs / 3)),
      );
      (entry.idleTimer as unknown as { unref?: () => void }).unref?.();
    }
  }

  async function handleSignal({
    deviceId,
    signal,
    bridge,
    isStillAuthorized,
  }: {
    deviceId: string;
    signal: P2pSignalRequest;
    bridge: HostP2pBridge;
    isStillAuthorized: () => boolean;
  }): Promise<P2pSignalResponse> {
    if (stopped || !enabled) {
      return { ok: false, peerId: signal?.peerId, error: 'p2p_disabled' };
    }
    if (!signal || typeof signal !== 'object' || !isValidPeerId(signal.peerId)) {
      return { ok: false, error: 'invalid_p2p_signal' };
    }
    const { peerId } = signal;

    if (signal.action === 'close') {
      const existing = peersById.get(peerId);
      if (existing && existing.deviceId === deviceId) {
        existing.close();
      }
      return { ok: true, action: 'closed', peerId };
    }

    if (signal.action === 'candidate') {
      const existing = peersById.get(peerId);
      if (!existing || existing.deviceId !== deviceId || existing.closed) {
        return { ok: false, peerId, error: 'p2p_peer_unknown' };
      }
      if (!isValidIceCandidate(signal.candidate)) {
        return { ok: false, peerId, error: 'invalid_ice_candidate' };
      }
      if (existing.trickleCount >= MAX_TRICKLE_CANDIDATES) {
        return { ok: false, peerId, error: 'p2p_candidate_limit' };
      }
      existing.trickleCount++;
      try {
        await existing.peer.addIceCandidate(signal.candidate);
      } catch {
        // Ignore late or inapplicable ICE candidates once connection is established.
      }
      const candidates = existing.pendingLocalCandidates.splice(0, MAX_ICE_CANDIDATES);
      return {
        ok: true,
        action: 'candidate_ack',
        peerId,
        ...(candidates.length ? { candidates } : {}),
      };
    }

    if (signal.action !== 'offer') {
      return { ok: false, peerId, error: 'unsupported_p2p_action' };
    }

    if (
      typeof signal.sdp !== 'string' ||
      !signal.sdp.startsWith('v=0') ||
      signal.sdp.length > MAX_SDP_BYTES
    ) {
      return { ok: false, peerId: signal.peerId, error: 'invalid_sdp' };
    }
    if (
      signal.candidates !== undefined &&
      (!Array.isArray(signal.candidates) ||
        signal.candidates.length > MAX_ICE_CANDIDATES ||
        signal.candidates.some((c) => !isValidIceCandidate(c)))
    ) {
      return { ok: false, peerId: signal.peerId, error: 'invalid_ice_candidate' };
    }

    // Enforce global and per-device peer limits before creating a new RTCPeerConnection.
    const existingSameId = peersById.get(signal.peerId);
    if (existingSameId) {
      if (existingSameId.deviceId !== deviceId) {
        return { ok: false, peerId: signal.peerId, error: 'p2p_peer_conflict' };
      }
      existingSameId.close();
    }
    const devicePeers = peersByDevice.get(deviceId);
    if (devicePeers && devicePeers.size >= maxPeersPerDevice) {
      const oldest = devicePeers.values().next().value;
      oldest?.close();
    }
    if (peersById.size >= maxTotalPeers) {
      return { ok: false, peerId: signal.peerId, error: 'p2p_limit_reached' };
    }

    // Resolve ICE servers BEFORE creating the peer connection (pre-answer).
    const iceServers = await resolveIceServers();
    if (stopped || !enabled || !isStillAuthorized()) {
      return { ok: false, peerId: signal.peerId, error: 'p2p_disabled' };
    }

    // Re-check limits after async ICE server resolution.
    if (peersById.size >= maxTotalPeers) {
      return { ok: false, peerId: signal.peerId, error: 'p2p_limit_reached' };
    }

    let peer: RtcPeerAdapter;
    try {
      peer = await options.peerFactory({ iceServers });
    } catch {
      return { ok: false, peerId: signal.peerId, error: 'p2p_unavailable' };
    }
    if (stopped || !enabled || !isStillAuthorized()) {
      try {
        peer.close();
      } catch {}
      return { ok: false, peerId: signal.peerId, error: 'p2p_aborted' };
    }

    // Register pending peer synchronously BEFORE any await so revocation during ICE gathering
    // cannot leak a zombie RTCPeerConnection (TOCTOU defense).
    const abort = new AbortController();
    const entry: ManagedHostPeer = {
      peerId: signal.peerId,
      deviceId,
      peer,
      abort,
      opened: false,
      closed: false,
      trickleCount: 0,
      pendingLocalCandidates: [],
      connectTimer: null,
      idleTimer: null,
      lastActivityAt: Date.now(),
      close() {
        if (entry.closed) return;
        entry.closed = true;
        abort.abort();
        if (entry.connectTimer) {
          clearTimeout(entry.connectTimer);
          entry.connectTimer = null;
        }
        if (entry.idleTimer) {
          clearInterval(entry.idleTimer);
          entry.idleTimer = null;
        }
        removePeer(entry);
        try {
          peer.close();
        } catch {}
      },
    };

    peersById.set(signal.peerId, entry);
    let set = peersByDevice.get(deviceId);
    if (!set) {
      set = new Set();
      peersByDevice.set(deviceId, set);
    }
    set.add(entry);

    if (connectTimeoutMs > 0) {
      entry.connectTimer = setTimeout(() => {
        if (!entry.closed && !entry.opened) entry.close();
      }, connectTimeoutMs);
      (entry.connectTimer as unknown as { unref?: () => void }).unref?.();
    }

    peer.onDataChannel((dc) => {
      if (entry.closed) {
        try {
          dc.close();
        } catch {}
        return;
      }
      if (dc.label !== P2P_DATA_CHANNEL_LABEL || entry.opened) {
        try {
          dc.close();
        } catch {}
        return;
      }
      if (dc.readyState === 'open') {
        attachDataChannel(entry, dc, bridge);
      } else {
        dc.onOpen(() => attachDataChannel(entry, dc, bridge));
        dc.onClose(() => {
          if (!entry.opened) entry.close();
        });
      }
    });

    peer.onConnectionStateChange((state) => {
      if (state === 'failed' || state === 'closed') {
        entry.close();
      }
    });

    peer.onIceCandidate((candidate) => {
      if (entry.closed || !candidate?.candidate) return;
      if (entry.pendingLocalCandidates.length < MAX_ICE_CANDIDATES) {
        entry.pendingLocalCandidates.push(candidate);
      }
    });

    try {
      await peer.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
      if (signal.candidates) {
        for (const c of signal.candidates) {
          if (entry.closed) break;
          await peer.addIceCandidate(c).catch(() => {});
        }
      }
      if (entry.closed || stopped || !enabled || !isStillAuthorized()) {
        entry.close();
        return { ok: false, peerId: signal.peerId, error: 'p2p_aborted' };
      }

      const answer = await peer.createAnswer();
      const gatherPromise = waitForIceGathering(peer, gatherTimeoutMs, abort.signal);
      await peer.setLocalDescription(answer);
      const gathered = await gatherPromise;

      // Re-verify authorization & active status after ICE gathering (revocation TOCTOU check).
      if (
        entry.closed ||
        stopped ||
        !enabled ||
        peersById.get(signal.peerId) !== entry ||
        !isStillAuthorized()
      ) {
        entry.close();
        return { ok: false, peerId: signal.peerId, error: 'p2p_aborted' };
      }

      const sdp = peer.localDescription?.sdp || answer.sdp;
      // Clear candidates already collected during initial gather.
      entry.pendingLocalCandidates.length = 0;
      return {
        ok: true,
        action: 'answer',
        peerId: signal.peerId,
        sdp,
        ...(gathered.length ? { candidates: gathered } : {}),
      };
    } catch {
      entry.close();
      return { ok: false, peerId: signal.peerId, error: 'p2p_failed' };
    }
  }

  return {
    get enabled() {
      return enabled;
    },
    setEnabled(next: boolean) {
      enabled = next;
      if (!enabled) closeAll();
    },
    setIceServers(next: readonly (string | IceServerConfig)[] | undefined) {
      explicitIceServers =
        next !== undefined ? normalizeIceServers(next, options, { strict: false }) : undefined;
    },
    get activePeerCount() {
      return peersById.size;
    },
    handleSignal,
    disconnectDevice,
    closeAll,
    stop() {
      stopped = true;
      closeAll();
    },
  };
}

export type WebRtcHostManager = ReturnType<typeof createWebRtcHostManager>;
