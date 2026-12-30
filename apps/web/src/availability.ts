import type { Host } from './browser.js';
import { probeHost } from '@hi-harness/secure-transport/client';
export type Status = 'online' | 'offline' | 'connecting' | 'reconnecting' | 'disconnected';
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
