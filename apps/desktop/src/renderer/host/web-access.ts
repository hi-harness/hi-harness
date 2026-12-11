import type { SyncTransport } from '@hh/client-sdk';

declare global {
  interface Window {
    __hhWebAccess?: {
      request(path: string, options?: RequestInit): Promise<Response>;
      sync?: SyncTransport;
    };
  }
}

export function browserRequest(path: string, options: RequestInit) {
  return window.__hhWebAccess?.request(path, options) ?? fetch(path, options);
}

export function browserSyncTransport() {
  return window.__hhWebAccess?.sync;
}
