import type {
  RtcDataChannelAdapter,
  RtcIceCandidateInit,
  RtcPeerAdapter,
  RtcSessionDescriptionInit,
  WebRtcPeerFactory,
} from './webrtc-types.js';

interface WeriftObservable<T> {
  subscribe(cb: (value: T) => void): unknown;
}

interface WeriftDataChannel {
  readonly label: string;
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onbufferedamountlow: (() => void) | null;
  send(data: Buffer): void;
  close(): void;
}

interface WeriftPeerConnection {
  readonly connectionState: string;
  readonly iceConnectionState: string;
  readonly iceGatheringState: string;
  readonly localDescription: { type: string; sdp: string } | null;
  readonly onIceCandidate: WeriftObservable<RtcIceCandidateInit | null | undefined>;
  readonly iceGatheringStateChange: WeriftObservable<string>;
  readonly connectionStateChange: WeriftObservable<string>;
  readonly iceConnectionStateChange: WeriftObservable<string>;
  readonly onDataChannel: WeriftObservable<WeriftDataChannel>;
  createDataChannel(label: string, options?: { ordered?: boolean }): WeriftDataChannel;
  createOffer(): Promise<{ type: string; sdp: string }>;
  createAnswer(): Promise<{ type: string; sdp: string }>;
  setLocalDescription(desc: RtcSessionDescriptionInit): Promise<void>;
  setRemoteDescription(desc: RtcSessionDescriptionInit): Promise<void>;
  addIceCandidate(candidate: RtcIceCandidateInit): Promise<void>;
  close(): Promise<void>;
}

interface WeriftModule {
  RTCPeerConnection: new (config: {
    iceServers: { urls: string | string[]; username?: string; credential?: string }[];
  }) => WeriftPeerConnection;
}

let cachedWerift: Promise<WeriftModule> | undefined;
function loadWerift(): Promise<WeriftModule> {
  // Lazy-load werift on first P2P session so Runtime startup pays zero WebRTC module cost.
  return (cachedWerift ??= import('werift') as unknown as Promise<WeriftModule>);
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function wrapWeriftDataChannel(dc: WeriftDataChannel): RtcDataChannelAdapter {
  try {
    dc.binaryType = 'arraybuffer';
  } catch {}
  return {
    get label() {
      return dc.label;
    },
    get readyState() {
      return dc.readyState as 'connecting' | 'open' | 'closing' | 'closed';
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    get bufferedAmountLowThreshold() {
      return dc.bufferedAmountLowThreshold;
    },
    set bufferedAmountLowThreshold(value: number) {
      dc.bufferedAmountLowThreshold = value;
    },
    send(data) {
      dc.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    },
    close() {
      dc.close();
    },
    onOpen(handler) {
      dc.onopen = handler;
    },
    onClose(handler) {
      dc.onclose = handler;
    },
    onError(handler) {
      dc.onerror = () => handler(new Error('webrtc_datachannel_error'));
    },
    onMessage(handler) {
      dc.onmessage = (ev) => {
        const bytes = toUint8Array(ev.data);
        if (bytes) handler(bytes);
      };
    },
    onBufferedAmountLow(handler) {
      dc.onbufferedamountlow = handler;
    },
  };
}

/**
 * Pure-JS Node.js WebRTC peer factory backed by `werift` (ICE/STUN/TURN + DTLS + SCTP DataChannel).
 * Node-only entry: never imported by `@hi-harness/secure-transport/client`.
 */
export function createNodeWebRtcPeerFactory(): WebRtcPeerFactory {
  return async ({ iceServers }): Promise<RtcPeerAdapter> => {
    const { RTCPeerConnection } = await loadWerift();
    const pc = new RTCPeerConnection({
      iceServers: iceServers.map((server) => ({
        urls: Array.isArray(server.urls) ? [...server.urls] : (server.urls as string),
        ...(server.username !== undefined ? { username: server.username } : {}),
        ...(server.credential !== undefined ? { credential: server.credential } : {}),
      })),
    });

    const iceCandidateHandlers: Array<(candidate: RtcIceCandidateInit | null) => void> = [];
    const gatheringHandlers: Array<(state: 'new' | 'gathering' | 'complete') => void> = [];
    const stateHandlers: Array<(state: string) => void> = [];
    const dcHandlers: Array<(channel: RtcDataChannelAdapter) => void> = [];

    pc.onIceCandidate.subscribe((candidate) => {
      const normalized = candidate?.candidate
        ? {
            candidate: candidate.candidate,
            sdpMid: candidate.sdpMid ?? null,
            sdpMLineIndex: candidate.sdpMLineIndex ?? null,
            ...(candidate.usernameFragment !== undefined
              ? { usernameFragment: candidate.usernameFragment }
              : {}),
          }
        : null;
      for (const h of iceCandidateHandlers) h(normalized);
    });

    pc.iceGatheringStateChange.subscribe((state) => {
      if (state === 'new' || state === 'gathering' || state === 'complete') {
        for (const h of gatheringHandlers) h(state);
      }
    });

    pc.connectionStateChange.subscribe((state) => {
      for (const h of stateHandlers) h(state);
    });
    pc.iceConnectionStateChange.subscribe((state) => {
      if (state === 'failed' || state === 'closed' || state === 'disconnected') {
        for (const h of stateHandlers) h(state);
      }
    });

    pc.onDataChannel.subscribe((dc) => {
      const wrapped = wrapWeriftDataChannel(dc);
      for (const h of dcHandlers) h(wrapped);
    });

    return {
      get connectionState() {
        return pc.connectionState;
      },
      get iceConnectionState() {
        return pc.iceConnectionState;
      },
      get iceGatheringState() {
        return pc.iceGatheringState as 'new' | 'gathering' | 'complete';
      },
      get localDescription(): RtcSessionDescriptionInit | null {
        const d = pc.localDescription;
        if (!d?.sdp || (d.type !== 'offer' && d.type !== 'answer')) return null;
        return { type: d.type, sdp: d.sdp };
      },
      createDataChannel(label, options) {
        return wrapWeriftDataChannel(pc.createDataChannel(label, options));
      },
      async createOffer() {
        const offer = await pc.createOffer();
        return { type: 'offer', sdp: offer.sdp };
      },
      async createAnswer() {
        const answer = await pc.createAnswer();
        return { type: 'answer', sdp: answer.sdp };
      },
      async setLocalDescription(desc) {
        await pc.setLocalDescription(desc);
      },
      async setRemoteDescription(desc) {
        await pc.setRemoteDescription(desc);
      },
      async addIceCandidate(candidate) {
        await pc.addIceCandidate(candidate);
      },
      onIceCandidate(handler) {
        iceCandidateHandlers.push(handler);
      },
      onIceGatheringStateChange(handler) {
        gatheringHandlers.push(handler);
      },
      onConnectionStateChange(handler) {
        stateHandlers.push(handler);
      },
      onDataChannel(handler) {
        dcHandlers.push(handler);
      },
      close() {
        void pc.close().catch(() => {});
      },
    };
  };
}
