import type { Host } from './hub-e2ee.ts';
import { relayOrigin } from './pairing.ts';
export type Status = 'online' | 'offline' | 'connecting' | 'reconnecting' | 'disconnected';
export async function probeHost(
  { hostId, directUrl, relayUrl }: Pick<Host, 'hostId' | 'directUrl' | 'relayUrl'>,
  signal?: AbortSignal,
): Promise<Status> {
  try {
    const base = relayOrigin(directUrl ?? relayUrl ?? '', {
      allowInsecureLoopbackHttp: !directUrl,
    }).replace(/^ws/, 'http');
    const path = directUrl
      ? '/healthz'
      : '/v1/relay/host-status?hostId=' + encodeURIComponent(hostId);
    const response = await fetch(base + path, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal,
    });
    if (!response.ok) return 'disconnected';
    const result = await response.json();
    if (!result.ok || (result.hostId && result.hostId !== hostId)) return 'disconnected';
    return directUrl || result.online === true ? 'online' : 'offline';
  } catch {
    return 'disconnected';
  }
}
export function watchHost(host: Host, update: (status: Status) => void) {
  let request: AbortController | undefined;
  function check() {
    request?.abort();
    if (document.hidden) return;
    const current = (request = new AbortController());
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(6000)]);
    void probeHost(host, signal).then((status) => {
      if (!current.signal.aborted) update(status);
    });
  }
  function offline() {
    request?.abort();
    update('disconnected');
  }
  check();
  const timer = setInterval(check, 15000);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('online', check);
  window.addEventListener('offline', offline);
  return () => {
    request?.abort();
    clearInterval(timer);
    document.removeEventListener('visibilitychange', check);
    window.removeEventListener('online', check);
    window.removeEventListener('offline', offline);
  };
}
