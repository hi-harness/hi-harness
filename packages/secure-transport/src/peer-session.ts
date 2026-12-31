import { type HubIceServer, type HubPeerOptions, isHubStunUrl } from './hub-peer.js';
import { peerDiagnostics } from './peer-diagnostics.js';
import { trickleIce } from './peer-ice.js';
import { peerWire } from './peer-wire.js';
import type { SecureHost } from './server.js';

type State = 'probing' | 'udp' | 'tcp' | 'p2p' | 'forced' | 'fallback' | 'unsupported' | 'closed';
type IceCandidate = {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
};

type StunConfig = { stunUrl?: string; cloudflareStun?: boolean };
type Signal = StunConfig & {
  type: 'path';
  action: 'start' | 'config' | 'offer' | 'answer' | 'stop' | 'candidate';
  candidate?: IceCandidate | null;
  connectionId?: string;
  force?: boolean;
  sdp?: string;
  unsupported?: boolean;
};
type Send = (message: Signal) => void;
interface Host extends StunConfig {
  secureHost: SecureHost;
  deviceId: string;
  connectionId: string;
  report(state: State): void;
}
const label = 'hh-hub-v1';
export const cloudflareStunHost = 'stun.cloudflare.com';
const cloudflareStunPort = 3478;

// A separate authenticated Hub stream owns one attempt and the resulting path.
export function createPeerSession(options: HubPeerOptions & { cooldown?: boolean }, host?: Host) {
  let pc: RTCPeerConnection | undefined;
  let wire: ReturnType<typeof peerWire> | undefined;
  const pending: (IceCandidate | null)[] = [];
  let applying = false;
  let count = 0;
  let send: Send | undefined;
  let phase: 'new' | 'waiting' | 'gathering' | 'connecting' | 'active' | 'stopped' | 'closed' =
    'new';
  let state: State = 'probing';
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const debug = options.onHubDiagnostic && peerDiagnostics(options.onHubDiagnostic);
  if (host) debug?.identify(host.connectionId);
  let remote: 'pending' | 'applying' | 'applied' = 'pending';
  const timeout = setTimeout(() => {
    if (phase !== 'connecting') return stop('fallback', 'timeout_' + phase);
    if (remote === 'pending') return stop('fallback', 'timeout_answer');
    if (remote === 'applying') return stop('fallback', 'timeout_remote_description');
    const connected =
      pc?.iceConnectionState === 'connected' || pc?.iceConnectionState === 'completed';
    stop('fallback', connected ? 'timeout_data_channel' : 'timeout_ice_checks');
  }, 4500);
  function report(next: State, attemptedPeer = false) {
    const settled = state === 'fallback' || state === 'unsupported' || state === 'forced';
    if (!host && options.onHubPathChange && !settled) {
      if (next === 'forced' || options.forceHubRelay) {
        options.onHubPathChange('relay', 'forced');
      } else if (next === 'closed' || next === 'fallback') {
        options.onHubPathChange(attemptedPeer ? 'fallback' : 'relay');
      } else {
        options.onHubPathChange(next === 'unsupported' ? 'relay' : next);
      }
    }
    state = next;
    host?.report(next);
  }
  function stop(reason: State, cause: string, notify = true) {
    if (phase === 'closed' || (phase === 'stopped' && reason !== 'closed')) return;
    debug?.finish(reason, cause, phase);
    const attemptedPeer = phase === 'gathering' || phase === 'connecting' || phase === 'active';
    phase = reason === 'closed' ? 'closed' : 'stopped';
    clearTimeout(timeout);
    pending.length = 0;
    if (phase === 'closed') clearInterval(heartbeat);
    if (notify && phase !== 'closed')
      send?.({
        type: 'path',
        action: 'stop',
        unsupported: reason === 'unsupported',
        ...(reason === 'forced' ? { force: true } : {}),
      });
    report(reason, attemptedPeer);
    const closing = wire;
    wire = undefined;
    closing?.close();
    const peer = pc;
    pc = undefined;
    if (peer) {
      peer.onicecandidate = null;
      peer.close();
    }
  }
  const fail = () => stop('fallback', 'peer_wire');
  function attach(dc: RTCDataChannel, peer: RTCPeerConnection) {
    if (pc !== peer || dc.label !== label || wire) return dc.close();
    debug?.log('channel.created', { readyState: dc.readyState });
    dc.onclose = () => {
      debug?.log('channel.close');
      if (pc === peer) stop('fallback', 'channel_closed');
    };
    dc.onerror = () => {
      debug?.log('channel.error');
      if (pc === peer) stop('fallback', 'channel_error');
    };
    const open = () => {
      if (wire || pc !== peer) return;
      clearTimeout(timeout);
      debug?.opened();
      wire = peerWire(dc, fail, host);
      phase = 'active';
      if (!host && !options.onHubPathChange) return;
      report('p2p');
      // Some implementations omit candidate statistics. Keep the protocol unknown in that case.
      void peer.getStats?.().then(
        (stats) => {
          if (pc !== peer) return;
          let selected: string | undefined;
          stats.forEach((entry) => {
            if (entry.type === 'transport' && entry.selectedCandidatePairId)
              selected = entry.selectedCandidatePairId;
          });
          stats.forEach((pair) => {
            if (
              pair.type !== 'candidate-pair' ||
              pair.state !== 'succeeded' ||
              (selected ? pair.id !== selected : !pair.nominated)
            )
              return;
            let protocol: unknown;
            stats.forEach((entry) => {
              if (entry.id === pair.localCandidateId) protocol = entry.protocol;
            });
            if (protocol === 'udp' || protocol === 'tcp') report(protocol);
          });
        },
        () => {
          if (pc === peer) report('p2p');
        },
      );
    };
    dc.onopen = open;
    if (dc.readyState === 'open') open();
  }
  async function drainCandidates() {
    const peer = pc;
    if (!peer || remote !== 'applied' || applying) return;
    applying = true;
    while (pc === peer && pending.length) {
      const candidate = pending.shift()!;
      try {
        // React Native ignores empty candidates. Some native implementations
        // reject the end marker, which is advisory and carries no address.
        await peer.addIceCandidate(candidate ?? { candidate: '', sdpMLineIndex: 0 });
        if (pc === peer && candidate) debug?.remoteCandidate(candidate.candidate);
      } catch {
        if (pc === peer && candidate) debug?.log('candidate.rejected');
      }
    }
    applying = false;
  }
  async function applyRemote(peer: RTCPeerConnection, type: 'offer' | 'answer', sdp: string) {
    remote = 'applying';
    debug?.description('received', type, sdp);
    try {
      await peer.setRemoteDescription({ type, sdp });
    } catch {
      if (pc === peer) stop('fallback', type + '_rejected');
      return;
    }
    if (pc !== peer) return;
    remote = 'applied';
    void drainCandidates();
    debug?.description('applied', type, peer.remoteDescription?.sdp);
  }
  async function negotiate(config: StunConfig, offer?: string) {
    phase = 'gathering';
    const url = config.stunUrl;
    const cloudflare = config.cloudflareStun === true;
    if (url !== undefined && !isHubStunUrl(url)) return stop('fallback', 'invalid_stun_url');
    debug?.log('config', {
      source: url ? 'runtime_custom' : cloudflare ? 'cloudflare' : 'none',
      port: url ? Number(/(?:\]|[\w.-]):(\d+)$/.exec(url)?.[1] ?? 3478) : undefined,
      ...(cloudflare ? { cloudflareStun: true, cloudflarePort: cloudflareStunPort } : {}),
    });
    const servers: HubIceServer[] = url ? [{ urls: url }] : [];
    if (cloudflare) servers.push({ urls: 'stun:' + cloudflareStunHost + ':' + cloudflareStunPort });
    let peer: RTCPeerConnection;
    try {
      peer = (await options.createHubPeer!(servers)) as RTCPeerConnection;
    } catch {
      return stop('unsupported', 'peer_creation');
    }
    if (phase !== 'gathering') return peer.close();
    pc = peer;
    debug?.observe(peer);
    peer.oniceconnectionstatechange = () => {
      if (pc !== peer) return;
      debug?.states();
      const ice = peer.iceConnectionState;
      // A transient disconnect during initial checks can recover within the
      // existing deadline. An established path still falls back immediately.
      if (ice === 'failed' || ice === 'closed' || (ice === 'disconnected' && wire))
        stop('fallback', 'ice_' + ice);
    };
    if (host) {
      peer.ondatachannel = (event) => attach(event.channel, peer);
      await applyRemote(peer, 'offer', offer!);
    } else {
      attach(peer.createDataChannel(label, { ordered: true }), peer);
    }
    if (pc !== peer) return;
    const type = host ? 'answer' : 'offer';
    debug?.log(type + '.creating');
    const desc = host ? await peer.createAnswer() : await peer.createOffer();
    if (pc !== peer) return;
    const flush = trickleIce(peer, (candidate) => {
      if (pc === peer) send?.({ type: 'path', action: 'candidate', candidate });
    });
    await peer.setLocalDescription(desc);
    if (pc !== peer) return;
    const sdp = peer.localDescription?.sdp;
    if (!sdp || sdp.length > 65536) return stop('fallback', 'invalid_local_sdp');
    phase = 'connecting';
    send?.({ type: 'path', action: type, sdp });
    debug?.description('sent', type, sdp);
    flush(sdp);
  }
  function receive(message: Signal) {
    if (phase === 'closed' || phase === 'stopped') return;
    if (message.action === 'candidate') {
      const value = message.candidate;
      if (
        ++count > 256 ||
        (value !== null &&
          (!value ||
            typeof value.candidate !== 'string' ||
            value.candidate.length > 4096 ||
            !/^candidate:[^\r\n]+$/.test(value.candidate) ||
            (value.sdpMid != null &&
              (typeof value.sdpMid !== 'string' || value.sdpMid.length > 256)) ||
            (value.sdpMLineIndex != null && value.sdpMLineIndex !== 0)))
      )
        return stop('fallback', 'invalid_candidate');
      pending.push(
        value && { candidate: value.candidate, sdpMid: value.sdpMid ?? null, sdpMLineIndex: 0 },
      );
      void drainCandidates();
      return;
    }
    if (message.action === 'stop') {
      // Older Runtimes send an unqualified stop even when enforcing relay.
      if (!host && phase === 'waiting' && (options.forceHubRelay || message.force === true))
        return stop('forced', 'force_relay', false);
      return stop(message.unsupported ? 'unsupported' : 'fallback', 'remote_stop', false);
    }
    if (host && phase === 'new' && message.action === 'start') {
      heartbeat = setInterval(() => report(state), 30_000);
      if (options.forceHubRelay || message.force) return stop('forced', 'force_relay');
      if (!options.createHubPeer) return stop('unsupported', 'peer_unavailable');
      phase = 'waiting';
      report('probing');
      send?.({
        type: 'path',
        action: 'config',
        connectionId: host.connectionId,
        ...(host.stunUrl ? { stunUrl: host.stunUrl } : {}),
        ...(host.cloudflareStun === true ? { cloudflareStun: true } : {}),
      });
      return;
    }
    if (!host && phase === 'waiting' && message.action === 'config') {
      if (options.cooldown) return stop('fallback', 'cooldown');
      if (!options.createHubPeer || options.forceHubRelay)
        return stop('fallback', 'unexpected_config');
      debug?.identify(message.connectionId);
      void negotiate(message).catch(() => stop('fallback', 'local_negotiation'));
      return;
    }
    const sdp = message.sdp;
    if (
      typeof sdp !== 'string' ||
      sdp.length > 65536 ||
      !/^m=application /m.test(sdp) ||
      /^m=(?!application )/m.test(sdp)
    )
      return stop('fallback', 'invalid_remote_sdp');
    if (host && phase === 'waiting' && message.action === 'offer') {
      void negotiate(host, sdp).catch(() => stop('fallback', 'local_negotiation'));
    } else if (!host && phase === 'connecting' && message.action === 'answer' && pc) {
      if (remote === 'pending') void applyRemote(pc, 'answer', sdp);
    } else stop('fallback', 'unexpected_signal');
  }
  return {
    get channel() {
      // Native adapters can silently discard sends between "closing" and the close event.
      if (wire && !wire.open) fail();
      return wire;
    },
    fallback: fail,
    business: debug?.business,
    start(transmit: Send) {
      send = transmit;
      if (!host && phase === 'new') {
        phase = 'waiting';
        debug?.log('control.ready');
        if (!options.forceHubRelay && !options.cooldown) options.onHubPathChange?.('probing');
        send({
          type: 'path',
          action: 'start',
          force: options.forceHubRelay === true,
        });
      }
    },
    receive,
    close() {
      stop('closed', 'control_closed', false);
    },
  };
}
export type PeerSession = ReturnType<typeof createPeerSession>;
