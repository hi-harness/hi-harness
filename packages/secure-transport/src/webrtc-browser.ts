import type {
  RtcDataChannelAdapter,
  RtcIceCandidateInit,
  RtcPeerAdapter,
  RtcSessionDescriptionInit,
  WebRtcPeerFactory,
} from './webrtc-types.js';

interface BrowserRtcDataChannel {
  readonly label: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onbufferedamountlow: (() => void) | null;
  send(data: ArrayBuffer | Uint8Array): void;
  close(): void;
}

interface BrowserRtcPeerConnection {
  readonly connectionState?: string;
  readonly iceConnectionState?: string;
  readonly iceGatheringState?: 'new' | 'gathering' | 'complete';
  readonly localDescription?: { type?: string; sdp?: string } | null;
  onicecandidate: ((ev: { candidate: RtcIceCandidateInit | null }) => void) | null;
  onicegatheringstatechange: (() => void) | null;
  onconnectionstatechange: (() => void) | null;
  oniceconnectionstatechange: (() => void) | null;
  ondatachannel: ((ev: { channel: BrowserRtcDataChannel }) => void) | null;
  createDataChannel(label: string, options?: { ordered?: boolean }): BrowserRtcDataChannel;
  createOffer(): Promise<{ type: string; sdp?: string }>;
  createAnswer(): Promise<{ type: string; sdp?: string }>;
  setLocalDescription(desc: RtcSessionDescriptionInit): Promise<void>;
  setRemoteDescription(desc: RtcSessionDescriptionInit): Promise<void>;
  addIceCandidate(candidate: RtcIceCandidateInit): Promise<void>;
  close(): void;
}

type BrowserRtcPeerConnectionCtor = new (config?: {
  iceServers?: readonly {
    urls: string | readonly string[];
    username?: string;
    credential?: string;
  }[];
}) => BrowserRtcPeerConnection;

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function wrapBrowserDataChannel(dc: BrowserRtcDataChannel): RtcDataChannelAdapter {
  try {
    dc.binaryType = 'arraybuffer';
  } catch {}
  return {
    get label() {
      return dc.label;
    },
    get readyState() {
      return dc.readyState;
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
      dc.send(data);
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
        if (bytes) {
          handler(bytes);
          return;
        }
        if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
          void ev.data
            .arrayBuffer()
            .then((buf) => handler(new Uint8Array(buf)))
            .catch(() => {});
        }
      };
    },
    onBufferedAmountLow(handler) {
      dc.onbufferedamountlow = handler;
    },
  };
}

/**
 * Returns a browser-native WebRTC peer factory when `globalThis.RTCPeerConnection` is available,
 * or `undefined` in runtimes without native browser WebRTC (such as Node.js or React Native without a module).
 */
export function createBrowserWebRtcPeerFactory(
  Ctor?: BrowserRtcPeerConnectionCtor,
): WebRtcPeerFactory | undefined {
  const PeerCtor =
    Ctor ??
    (globalThis as unknown as { RTCPeerConnection?: BrowserRtcPeerConnectionCtor })
      .RTCPeerConnection;
  if (typeof PeerCtor !== 'function') return undefined;

  return ({ iceServers }): RtcPeerAdapter => {
    const pc = new PeerCtor({ iceServers });
    const iceCandidateHandlers: Array<(candidate: RtcIceCandidateInit | null) => void> = [];
    const gatheringHandlers: Array<(state: 'new' | 'gathering' | 'complete') => void> = [];
    const stateHandlers: Array<(state: string) => void> = [];
    const dcHandlers: Array<(channel: RtcDataChannelAdapter) => void> = [];

    pc.onicecandidate = (ev) => {
      const candidate = ev.candidate
        ? {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid ?? null,
            sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
            ...(ev.candidate.usernameFragment !== undefined
              ? { usernameFragment: ev.candidate.usernameFragment }
              : {}),
          }
        : null;
      for (const h of iceCandidateHandlers) h(candidate);
    };
    pc.onicegatheringstatechange = () => {
      const state = pc.iceGatheringState ?? 'new';
      for (const h of gatheringHandlers) h(state);
    };
    const emitState = () => {
      const state = pc.connectionState ?? pc.iceConnectionState ?? 'new';
      for (const h of stateHandlers) h(state);
    };
    pc.onconnectionstatechange = emitState;
    pc.oniceconnectionstatechange = emitState;
    pc.ondatachannel = (ev) => {
      const wrapped = wrapBrowserDataChannel(ev.channel);
      for (const h of dcHandlers) h(wrapped);
    };

    return {
      get connectionState() {
        return pc.connectionState ?? pc.iceConnectionState ?? 'new';
      },
      get iceConnectionState() {
        return pc.iceConnectionState ?? 'new';
      },
      get iceGatheringState() {
        return pc.iceGatheringState ?? 'new';
      },
      get localDescription(): RtcSessionDescriptionInit | null {
        const d = pc.localDescription;
        if (!d?.sdp || (d.type !== 'offer' && d.type !== 'answer')) return null;
        return { type: d.type, sdp: d.sdp };
      },
      createDataChannel(label, options) {
        return wrapBrowserDataChannel(pc.createDataChannel(label, options));
      },
      async createOffer() {
        const offer = await pc.createOffer();
        return { type: 'offer', sdp: offer.sdp ?? '' };
      },
      async createAnswer() {
        const answer = await pc.createAnswer();
        return { type: 'answer', sdp: answer.sdp ?? '' };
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
        pc.close();
      },
    };
  };
}
