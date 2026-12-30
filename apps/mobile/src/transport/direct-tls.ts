import { requireNativeModule } from 'expo';
import {
  createAuthenticatedTransportWithNative,
  createDirectTlsFetchWithNative,
  createDirectTlsSyncTransportWithNative,
  type DirectTlsTrust,
  type MobileAuthenticatedTransport,
  type NativeDirectTlsModule,
} from './direct-tls-core';

export {
  DirectTlsError,
  assertSecureDirectUrl,
  assertValidDirectTlsTrust,
  createAuthenticatedTransportWithNative,
  createDirectTlsFetchWithNative,
  createDirectTlsSyncTransportWithNative,
  parseDirectUrl,
  type DirectTlsTrust,
  type MobileAuthenticatedTransport,
  type NativeDirectTlsModule,
  type NativeTlsRequestOptions,
  type NativeTlsResponse,
} from './direct-tls-core';

let cachedNativeModule: NativeDirectTlsModule | null = null;

export function getNativeDirectTlsModule(): NativeDirectTlsModule {
  if (!cachedNativeModule) {
    cachedNativeModule = requireNativeModule<NativeDirectTlsModule>('HhDirectTls');
  }
  return cachedNativeModule;
}

export function createDirectTlsFetch(
  trust: DirectTlsTrust,
  options?: { signal?: AbortSignal; timeoutMs?: number; allowInsecureLoopbackHttp?: boolean },
): typeof fetch {
  return createDirectTlsFetchWithNative(getNativeDirectTlsModule(), trust, options);
}

export function createDirectTlsSyncTransport(
  baseUrl: string,
  trust: DirectTlsTrust,
  authOptions: {
    token: string;
    agentId?: string;
    mode?: 'invalidate';
    allowInsecureLoopbackHttp?: boolean;
  },
) {
  return createDirectTlsSyncTransportWithNative(
    getNativeDirectTlsModule(),
    baseUrl,
    trust,
    authOptions,
  );
}

export function createAuthenticatedTransport(config: {
  baseUrl: string;
  signal?: AbortSignal;
  trust: DirectTlsTrust;
  token: string;
  agentId?: string;
  allowInsecureLoopbackHttp?: boolean;
}): MobileAuthenticatedTransport {
  return createAuthenticatedTransportWithNative(getNativeDirectTlsModule(), config);
}

export function clearAllDirectTlsSessions(): void {
  try {
    getNativeDirectTlsModule().clearTrustSessions();
  } catch {
    // Ignore when native module is unavailable
  }
}
