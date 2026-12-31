// Keep platform RTC types out of declarations used by Node and React Native.
export interface HubIceServer {
  urls: string;
}
export type HubPeerFactory = (iceServers: HubIceServer[]) => Promise<unknown>;
export type HubPath = 'probing' | 'p2p' | 'udp' | 'tcp' | 'relay' | 'fallback';
export interface HubPeerDiagnostic {
  attempt: string;
  connectionId?: string;
  timestamp: string;
  elapsedMs: number;
  event: string;
  details: Readonly<Record<string, unknown>>;
}
export interface HubPeerOptions {
  /** Opt-in debug events include IP addresses. Never pass raw SDP or credentials. */
  onHubDiagnostic?: (event: HubPeerDiagnostic) => void;
  createHubPeer?: HubPeerFactory;
  forceHubRelay?: boolean;
  /** A relay is marked forced only when the client or the paired Runtime confirms it. */
  onHubPathChange?: (path: HubPath, reason?: 'forced') => void;
}

export function isHubStunUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 265) return false;
  const match = /^stun:(\[[a-fA-F0-9:]+\]|[a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?$/.exec(value);
  if (!match || (match[2] && (+match[2] < 1 || +match[2] > 65535))) return false;
  return isHubStunHost(match[1]);
}

export function isHubStunHost(host: unknown): host is string {
  if (typeof host !== 'string' || !host || host.length > 253) return false;
  if (host.includes(':')) {
    const literal = host.startsWith('[') ? host : '[' + host + ']';
    if (!/^\[[a-fA-F0-9:]+\]$/.test(literal)) return false;
    try {
      return new URL('https://' + literal).hostname.startsWith('[');
    } catch {
      return false;
    }
  }
  const labels = host.split('.');
  if (/^[0-9.]+$/.test(host)) {
    return (
      labels.length === 4 && labels.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && +part <= 255)
    );
  }
  return labels.every((label) => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label));
}
