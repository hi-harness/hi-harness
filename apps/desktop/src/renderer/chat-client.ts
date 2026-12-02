import { desktopBridge, installedWindowsSync } from './desktop-bridge.js';
import {
  createChatClient,
  createIngestionClient,
  createMemoryClient,
  createSyncConnection,
  webSocketTransport,
  type ChatTransport,
} from '@hh/client-sdk';
import { nativeSyncTransport } from './native-sync.js';
import { desktopIdentity } from './account-client.js';

const transport: ChatTransport = {
  connect(options) {
    const native = desktopBridge() ?? installedWindowsSync();
    const transport = native
      ? nativeSyncTransport(native, window, desktopIdentity() ?? undefined)
      : webSocketTransport(
          location.origin.replace(/^http/, 'ws') +
            '/hh-sync?identity=' +
            encodeURIComponent(desktopIdentity() ?? ''),
          {},
        );
    return createSyncConnection(transport, options);
  },
  async request(path, method = 'GET', body) {
    const native = desktopBridge();
    if (native) {
      try {
        return await native.postMessage({
          method: 'chatRequest',
          path,
          verb: method,
          identity: desktopIdentity(),
          ...(body === undefined ? {} : { body }),
        });
      } catch (error) {
        const code = error instanceof Error ? error.message : String(error);
        if (['unauthenticated', 'identity_changed'].includes(code))
          window.dispatchEvent(new Event('hh-session-expired'));
        throw error;
      }
    }
    const response = await fetch('/hh-api' + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-hh-identity': desktopIdentity() ?? '' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(
        path.startsWith('/v1/harness-installations')
          ? method === 'GET'
            ? 60_000
            : 1_200_000
          : method === 'GET'
            ? 15_000
            : path.endsWith('/reconnect') || path === '/v1/conversations/storage-version'
              ? 600_000
              : 120_000,
      ),
    });
    if (!response.ok) {
      const body = await response.json();
      const code = typeof body.error === 'string' ? body.error : body.error?.code;
      if (code === 'unauthenticated' || code === 'identity_changed')
        window.dispatchEvent(new Event('hh-session-expired'));
      throw new Error(code || 'gateway_http_' + response.status);
    }
    return response.json();
  },
};
export const client = createChatClient(transport);
export const ingestionClient = createIngestionClient(transport);
export const memoryClient = createMemoryClient(transport);

const close = () => client.close();
const restore = (event: PageTransitionEvent) => {
  if (event.persisted) location.reload();
};
window.addEventListener('pagehide', close, { once: true });
window.addEventListener('pageshow', restore);
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    close();
    window.removeEventListener('pagehide', close);
    window.removeEventListener('pageshow', restore);
  });
