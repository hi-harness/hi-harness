import type { IceServerConfig } from '@hi-harness/contracts';
import { relayOrigin, type RelayPolicy } from './pairing.js';

export type { IceServerConfig };

export const P2P_DATA_CHANNEL_LABEL = 'hh-e2ee-v1';

export interface RtcSessionDescriptionInit {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface RtcIceCandidateInit {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export interface RtcDataChannelAdapter {
  readonly label: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: Uint8Array): void;
  close(): void;
  onOpen(handler: () => void): void;
  onClose(handler: () => void): void;
  onError(handler: (error: Error) => void): void;
  onMessage(handler: (data: Uint8Array) => void): void;
  onBufferedAmountLow(handler: () => void): void;
}

export interface RtcPeerAdapter {
  readonly connectionState: string;
  readonly iceConnectionState: string;
  readonly iceGatheringState: 'new' | 'gathering' | 'complete';
  readonly localDescription: RtcSessionDescriptionInit | null;
  createDataChannel(label: string, options?: { ordered?: boolean }): RtcDataChannelAdapter;
  createOffer(): Promise<RtcSessionDescriptionInit>;
  createAnswer(): Promise<RtcSessionDescriptionInit>;
  setLocalDescription(desc: RtcSessionDescriptionInit): Promise<void>;
  setRemoteDescription(desc: RtcSessionDescriptionInit): Promise<void>;
  addIceCandidate(candidate: RtcIceCandidateInit): Promise<void>;
  onIceCandidate(handler: (candidate: RtcIceCandidateInit | null) => void): void;
  onIceGatheringStateChange(handler: (state: 'new' | 'gathering' | 'complete') => void): void;
  onConnectionStateChange(handler: (state: string) => void): void;
  onDataChannel(handler: (channel: RtcDataChannelAdapter) => void): void;
  close(): void;
}

export type WebRtcPeerFactory = (options: {
  iceServers: readonly IceServerConfig[];
}) => RtcPeerAdapter | Promise<RtcPeerAdapter>;

export interface WebRtcP2pOptions {
  /** Enable background WebRTC NAT-traversal upgrade when connected through Hub. Default: true when peerFactory is provided. */
  enabled?: boolean;
  /** Platform WebRTC peer factory (browser native, Node werift, or mobile adapter). */
  peerFactory?: WebRtcPeerFactory;
  /** Explicit STUN/TURN servers. Pass `[]` for LAN-only; omit (`undefined`) to query Hub `/v1/relay/ice-servers`. */
  iceServers?: readonly (string | IceServerConfig)[];
  /** Optional custom async resolver for ICE servers (used before createOffer). */
  resolveIceServers?: () => Promise<readonly IceServerConfig[]>;
  /** Max time to wait for local ICE gathering before sending offer. Default: 2500ms. */
  iceGatherTimeoutMs?: number;
  /** Max time to wait for ICE/DTLS + DataChannel open + liveness probe. Default: 10000ms. */
  connectTimeoutMs?: number;
  /** Initial retry delay after a failed P2P upgrade attempt. Default: 30000ms. */
  retryDelayMs?: number;
  /** Max retry backoff delay. Default: 120000ms. */
  maxRetryDelayMs?: number;
  /** DataChannel keepalive interval in ms. Default: 15000ms. */
  keepaliveMs?: number;
}

export type P2pSignalRequest =
  | {
      action: 'offer';
      peerId: string;
      sdp: string;
      candidates?: readonly RtcIceCandidateInit[];
    }
  | {
      action: 'candidate';
      peerId: string;
      candidate: RtcIceCandidateInit;
    }
  | {
      action: 'close';
      peerId: string;
    };

export type P2pSignalResponse =
  | {
      ok: true;
      action: 'answer';
      peerId: string;
      sdp: string;
      candidates?: readonly RtcIceCandidateInit[];
      requestSeq?: number;
    }
  | {
      ok: true;
      action: 'candidate_ack';
      peerId: string;
      candidates?: readonly RtcIceCandidateInit[];
      requestSeq?: number;
    }
  | {
      ok: true;
      action: 'closed';
      peerId: string;
      requestSeq?: number;
    }
  | {
      ok: false;
      peerId?: string;
      error: string;
      requestSeq?: number;
    };

export const MAX_ICE_SERVERS = 4;
export const MAX_ICE_URLS_PER_SERVER = 4;
export const MAX_SDP_BYTES = 64 * 1024;
export const MAX_ICE_CANDIDATES = 64;
export const MAX_TRICKLE_CANDIDATES = 20;

const ICE_URL_SCHEME = /^(stuns?|turns?):/i;
const CONTROL_OR_SPACE = /[\x00-\x20\x7f]/;

function isPrivateOrLoopbackIceHost(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    clean === 'localhost' ||
    clean === '::1' ||
    clean === '0.0.0.0' ||
    clean === '::' ||
    clean.endsWith('.localhost')
  )
    return true;
  if (/^127\./.test(clean) || /^10\./.test(clean) || /^192\.168\./.test(clean)) return true;
  const m172 = /^172\.(\d{1,3})\./.exec(clean);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^169\.254\./.test(clean) || /^fe80:/i.test(clean) || /^f[cd][0-9a-f]{2}:/i.test(clean))
    return true;
  return false;
}

export function validateIceUrl(value: unknown, policy: RelayPolicy = {}): string {
  if (typeof value !== 'string') throw new Error('invalid_ice_url');
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    CONTROL_OR_SPACE.test(trimmed) ||
    !ICE_URL_SCHEME.test(trimmed)
  )
    throw new Error('invalid_ice_url');
  const rest = trimmed.slice(trimmed.indexOf(':') + 1);
  // RFC 7064/7065 allow stun:host[:port] or stun://host[:port][?transport=udp|tcp]
  const normalized = rest.startsWith('//') ? rest.slice(2) : rest;
  const [authority, query] = normalized.split('?');
  if (!authority || authority.includes('/') || authority.includes('@') || authority.includes('#'))
    throw new Error('invalid_ice_url');
  if (query !== undefined && !/^transport=(udp|tcp)$/i.test(query))
    throw new Error('invalid_ice_url');
  let host: string;
  let portStr: string | undefined;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 2) throw new Error('invalid_ice_url');
    host = authority.slice(0, close + 1);
    const tail = authority.slice(close + 1);
    if (tail) {
      if (!tail.startsWith(':')) throw new Error('invalid_ice_url');
      portStr = tail.slice(1);
    }
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon >= 0) {
      host = authority.slice(0, colon);
      portStr = authority.slice(colon + 1);
    } else {
      host = authority;
    }
  }
  if (!host || host.length > 255) throw new Error('invalid_ice_url');
  if (portStr !== undefined) {
    if (!/^\d{1,5}$/.test(portStr)) throw new Error('invalid_ice_url');
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_ice_url');
  }
  if (!policy.allowInsecureLoopbackHttp && isPrivateOrLoopbackIceHost(host)) {
    throw new Error('insecure_ice_url');
  }
  return trimmed;
}

export function normalizeIceServers(
  input: unknown,
  policy: RelayPolicy = {},
  { strict = false }: { strict?: boolean } = {},
): IceServerConfig[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    if (strict) throw new Error('invalid_ice_servers');
    return [];
  }
  if (strict && input.length > MAX_ICE_SERVERS) throw new Error('too_many_ice_servers');
  const out: IceServerConfig[] = [];
  for (const raw of input.slice(0, MAX_ICE_SERVERS)) {
    try {
      if (typeof raw === 'string') {
        out.push({ urls: validateIceUrl(raw, policy) });
        continue;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        if (strict) throw new Error('invalid_ice_server');
        continue;
      }
      const entry = raw as Record<string, unknown>;
      const rawUrls = Array.isArray(entry['urls']) ? entry['urls'] : [entry['urls']];
      if (!rawUrls.length || rawUrls.length > MAX_ICE_URLS_PER_SERVER)
        throw new Error('invalid_ice_urls');
      const urls = rawUrls.map((u) => validateIceUrl(u, policy));
      const username = entry['username'];
      const credential = entry['credential'];
      if (
        username !== undefined &&
        (typeof username !== 'string' || username.length > 512 || /[\x00-\x1f]/.test(username))
      )
        throw new Error('invalid_ice_username');
      if (
        credential !== undefined &&
        (typeof credential !== 'string' ||
          credential.length > 1024 ||
          /[\x00-\x1f]/.test(credential))
      )
        throw new Error('invalid_ice_credential');
      out.push({
        urls: urls.length === 1 ? urls[0]! : urls,
        ...(username !== undefined ? { username } : {}),
        ...(credential !== undefined ? { credential } : {}),
      });
    } catch (err) {
      if (strict) throw err;
    }
  }
  return out;
}

export function iceServerDisplayUrls(servers: readonly (string | IceServerConfig)[]): string[] {
  const urls: string[] = [];
  for (const server of servers) {
    if (typeof server === 'string') {
      if (!urls.includes(server)) urls.push(server);
      continue;
    }
    const list = Array.isArray(server.urls) ? server.urls : [server.urls];
    for (const u of list) {
      if (!urls.includes(u)) urls.push(u);
    }
  }
  return urls;
}

const iceServerCache = new Map<
  string,
  { expiresAt: number; servers: readonly IceServerConfig[] }
>();
const ICE_CACHE_TTL_MS = 5 * 60_000;

/**
 * Best-effort discovery of Hub-advertised ICE/STUN servers before WebRTC offer/answer creation.
 * Returns `[]` on 404, timeout, or invalid payload so connections degrade cleanly to host candidates.
 */
export async function fetchHubIceServers(
  relayUrl: string,
  options: RelayPolicy & { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<readonly IceServerConfig[]> {
  let origin: string;
  try {
    origin = relayOrigin(relayUrl, options).replace(/^ws/, 'http');
  } catch {
    return [];
  }
  const cacheKey = `${origin}|${options.allowInsecureLoopbackHttp ? '1' : '0'}`;
  const cached = iceServerCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.servers;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 2000);
  try {
    const response = await fetchImpl(`${origin}/v1/relay/ice-servers`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const data = (await response.json().catch(() => null)) as {
      ok?: boolean;
      iceServers?: unknown;
    } | null;
    if (!data?.ok) return [];
    const servers = normalizeIceServers(data.iceServers, options, { strict: false });
    if (iceServerCache.size >= 64) iceServerCache.delete(iceServerCache.keys().next().value!);
    iceServerCache.set(cacheKey, { expiresAt: Date.now() + ICE_CACHE_TTL_MS, servers });
    return servers;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function clearIceServerCache() {
  iceServerCache.clear();
}

export function isValidIceCandidate(value: unknown): value is RtcIceCandidateInit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  if (typeof c['candidate'] !== 'string' || c['candidate'].length > 2048) return false;
  if (c['sdpMid'] !== undefined && c['sdpMid'] !== null && typeof c['sdpMid'] !== 'string')
    return false;
  if (
    c['sdpMLineIndex'] !== undefined &&
    c['sdpMLineIndex'] !== null &&
    (typeof c['sdpMLineIndex'] !== 'number' || !Number.isInteger(c['sdpMLineIndex']))
  )
    return false;
  if (
    c['usernameFragment'] !== undefined &&
    c['usernameFragment'] !== null &&
    typeof c['usernameFragment'] !== 'string'
  )
    return false;
  return true;
}

/**
 * Wait until local ICE gathering reaches `complete` or a bounded timeout elapses so gathered
 * host + STUN reflexive candidates are embedded in localDescription.sdp for 1-RTT signaling.
 */
export async function waitForIceGathering(
  peer: RtcPeerAdapter,
  timeoutMs = 2500,
  signal?: AbortSignal,
): Promise<RtcIceCandidateInit[]> {
  const candidates: RtcIceCandidateInit[] = [];
  if (peer.iceGatheringState === 'complete') return candidates;

  return new Promise<RtcIceCandidateInit[]>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(candidates);
    };

    const onAbort = () => finish(new Error('ice_gathering_aborted'));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort);

    peer.onIceCandidate((candidate) => {
      if (settled) return;
      if (!candidate || !candidate.candidate) {
        finish();
        return;
      }
      if (candidates.length < MAX_ICE_CANDIDATES) candidates.push(candidate);
    });

    peer.onIceGatheringStateChange((state) => {
      if (!settled && state === 'complete') finish();
    });

    timer = setTimeout(() => finish(), Math.max(50, timeoutMs));
  });
}
