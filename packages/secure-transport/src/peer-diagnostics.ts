import type { HubPeerDiagnostic } from './hub-peer.js';
import { candidateFields } from './peer-ice.js';

function address(value: unknown) {
  if (typeof value !== 'string' || !value) return;
  if (
    /^\d{1,3}(\.\d{1,3}){3}$/.test(value) ||
    (value.includes(':') && /^[\da-f:.]{2,45}$/i.test(value))
  )
    return value;
  return value.endsWith('.local') ? 'mdns' : 'redacted';
}

function oneOf(value: unknown, allowed: string[]) {
  return typeof value === 'string' && allowed.includes(value) ? value : undefined;
}

function numeric(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function candidate(line: string) {
  const fields = candidateFields(line);
  const extension = (name: string) => {
    const index = fields.indexOf(name, 8);
    return index < 0 ? undefined : fields[index + 1];
  };
  return {
    type: /^(host|srflx|prflx|relay)$/.test(fields[7] ?? '') ? fields[7] : 'unknown',
    protocol: /^(udp|tcp)$/i.test(fields[2] ?? '') ? fields[2]?.toLowerCase() : 'unknown',
    address: address(fields[4]),
    port: numeric(Number(fields[5])),
    relatedAddress: address(extension('raddr')),
    relatedPort: numeric(Number(extension('rport'))),
    networkId: numeric(Number(extension('network-id'))),
  };
}

// Native stats can contain credentials, URLs, certificate data and arbitrary
// peer strings. Select individual fields and join pairs by ID only in memory.
function summarize(stats: RTCStatsReport) {
  const candidates = new Map<string, object>();
  let selected: string | undefined;
  stats.forEach((entry) => {
    if (entry.type === 'transport') selected = entry.selectedCandidatePairId;
    if (entry.type !== 'local-candidate' && entry.type !== 'remote-candidate') return;
    candidates.set(entry.id, {
      side: entry.type === 'local-candidate' ? 'local' : 'remote',
      type: oneOf(entry.candidateType, ['host', 'srflx', 'prflx', 'relay']),
      protocol: oneOf(entry.protocol, ['udp', 'tcp']),
      address: address(entry.address ?? entry.ip),
      port: numeric(entry.port),
      relatedAddress: address(entry.relatedAddress),
      relatedPort: numeric(entry.relatedPort),
      networkType: oneOf(entry.networkType, [
        'cellular',
        'ethernet',
        'wifi',
        'vpn',
        'wimax',
        'unknown',
      ]),
    });
  });
  const pairs: object[] = [];
  const channels: object[] = [];
  stats.forEach((entry) => {
    if (entry.type === 'candidate-pair') {
      pairs.push({
        local: candidates.get(entry.localCandidateId),
        remote: candidates.get(entry.remoteCandidateId),
        state: oneOf(entry.state, ['frozen', 'waiting', 'in-progress', 'failed', 'succeeded']),
        // The iOS stats bridge serializes Objective-C booleans as 0 and 1.
        nominated:
          typeof entry.nominated === 'boolean' || entry.nominated === 0 || entry.nominated === 1
            ? Boolean(entry.nominated)
            : undefined,
        selected: selected ? selected === entry.id : undefined,
        requestsSent: numeric(entry.requestsSent),
        requestsReceived: numeric(entry.requestsReceived),
        responsesSent: numeric(entry.responsesSent),
        responsesReceived: numeric(entry.responsesReceived),
        bytesSent: numeric(entry.bytesSent),
        bytesReceived: numeric(entry.bytesReceived),
      });
    } else if (entry.type === 'data-channel') {
      channels.push({
        state: oneOf(entry.state, ['connecting', 'open', 'closing', 'closed']),
        bytesSent: numeric(entry.bytesSent),
        bytesReceived: numeric(entry.bytesReceived),
      });
    }
  });
  return { candidates: [...candidates.values()], pairs, channels };
}

let serial = 0;
export function peerDiagnostics(emit: (event: HubPeerDiagnostic) => void) {
  const start = performance.now();
  const attempt = Date.now().toString(36) + '-' + ++serial;
  let connectionId: string | undefined;
  let peer: RTCPeerConnection | undefined;
  let sampling: ReturnType<typeof setInterval> | undefined;
  let reading = false;
  let sent = false;
  let active = false;
  const activity = new Set<string>();
  function log(event: string, details: Record<string, unknown> = {}) {
    try {
      emit({
        attempt,
        ...(connectionId ? { connectionId } : {}),
        timestamp: new Date().toISOString(),
        elapsedMs: Math.round(performance.now() - start),
        event,
        details,
      });
    } catch {
      // A failed debug sink must never interrupt a connection.
    }
  }
  function states() {
    log('states', {
      iceGatheringState: peer?.iceGatheringState,
      iceConnectionState: peer?.iceConnectionState,
      connectionState: peer?.connectionState,
    });
  }
  async function sample(reason: string) {
    if (reading || !peer?.getStats) return;
    reading = true;
    try {
      const stats = await peer.getStats();
      const summary = summarize(stats);
      if (!summary.candidates.length && !summary.pairs.length && reason === 'final') {
        log('stats.unavailable', { reason });
        return;
      }
      log('stats', { reason, ...summary });
    } catch {
      log('stats.unavailable', { reason });
    } finally {
      reading = false;
    }
  }
  function local(event: RTCPeerConnectionIceEvent) {
    if (event.candidate?.candidate)
      log('candidate.local', { ...candidate(event.candidate.candidate), late: sent });
  }
  function error(event: RTCPeerConnectionIceErrorEvent) {
    log('icecandidateerror', {
      errorCode: numeric(event.errorCode),
      address: address(event.address),
      port: numeric(event.port),
    });
  }
  log('start');
  return {
    log,
    states,
    remoteCandidate(line: string) {
      log('candidate.remote', candidate(line));
    },
    identify(id?: string) {
      if (id && /^[0-9a-f]{24}$/.test(id)) connectionId = id;
    },
    observe(pc: RTCPeerConnection) {
      peer = pc;
      states();
      pc.addEventListener?.('icecandidate', local);
      pc.addEventListener?.('icegatheringstatechange', states);
      pc.addEventListener?.('connectionstatechange', states);
      pc.onicecandidateerror = error;
    },
    description(event: 'sent' | 'received' | 'applied', type: 'offer' | 'answer', sdp?: string) {
      if (event === 'sent') sent = true;
      log(type + '.' + event, {
        available: sdp !== undefined,
        candidates: sdp
          ?.split(/\r?\n/)
          .filter((line) => line.startsWith('a=candidate:'))
          .map(candidate),
      });
      if (event === 'applied' && peer && !active && !sampling) {
        void sample('remote');
        sampling = setInterval(() => void sample('checking'), 500);
      }
    },
    opened() {
      active = true;
      clearInterval(sampling);
      log('channel.open');
      void sample('open');
    },
    business(kind: 'rpc' | 'sync', p2p: boolean) {
      const path = p2p ? 'p2p' : 'relay';
      if (activity.has(kind + path)) return;
      activity.add(kind + path);
      log(kind + '.received', { path });
      if (p2p) void sample(kind);
    },
    finish(state: string, reason: string, phase: string) {
      clearInterval(sampling);
      if (peer) {
        states();
        void sample('final');
        peer.removeEventListener?.('icecandidate', local);
        peer.removeEventListener?.('icegatheringstatechange', states);
        peer.removeEventListener?.('connectionstatechange', states);
        peer.onicecandidateerror = null;
        peer = undefined;
      }
      log(state, { reason, phase });
    },
  };
}
