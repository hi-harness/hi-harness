import type { EncryptedRoute } from '@hi-harness/contracts';
import { createGatewayClient, GatewayClientError, type SyncOptions } from '@hi-harness/client-sdk';
import {
  createHubRelayChannel,
  createAutoChannel,
  createSecureTransport,
  generateIdentity,
  parseHubPairingUri,
  pairDevice,
  relayOrigin,
  type Identity,
  type WireChannel,
  type RelayPolicy,
  type RawRequest,
  type RawResponse,
} from '@hi-harness/secure-transport/client';
import type { MobileAuthenticatedTransport } from './direct-tls-core';

export interface HubFileIO {
  readBase64(uri: string): Promise<string>;
  writeBase64(uri: string, data: string): Promise<void>;
}
interface Endpoint {
  directUrl?: string;
  relayUrl?: string;
  tlsFingerprintSha256?: string;
}
type DirectChannelFactory = (
  url: string,
  hostId: string,
  deviceId: string,
  pin?: string,
) => WireChannel;
interface ChannelOptions extends RelayPolicy {
  directChannel?: DirectChannelFactory;
}
function openChannel(
  endpoint: Endpoint & { hostId: string },
  deviceId: string,
  options: ChannelOptions,
) {
  const { hostId, directUrl, relayUrl, tlsFingerprintSha256 } = endpoint;
  if (directUrl !== undefined && (relayUrl !== undefined || !directUrl.startsWith('https://')))
    throw new Error('invalid_direct_origin');
  const baseUrl = relayOrigin(directUrl ?? relayUrl ?? '', options).replace(/^ws/, 'http');
  if (directUrl && options.directChannel) {
    return {
      baseUrl,
      channel: options.directChannel(baseUrl, hostId, deviceId, tlsFingerprintSha256),
    };
  }
  if (tlsFingerprintSha256) throw new Error('Direct TLS pinning unavailable');
  const channel = createHubRelayChannel({
    hostId,
    deviceId,
    ...(directUrl ? { directUrl: baseUrl } : { relayUrl: baseUrl }),
    allowInsecureLoopbackHttp: options.allowInsecureLoopbackHttp === true,
  });
  return { channel, baseUrl };
}
export interface HubConnection extends ChannelOptions, Endpoint {
  encryptedRoutes?: readonly EncryptedRoute[];
  hostId: string;
  hostSignPublic: string;
  deviceIdentity: Identity;
  agentId?: string;
}
export async function pairHubWithUri(
  uri: string,
  options: ChannelOptions & {
    deviceIdentity?: Identity;
    deviceName?: string;
    platform?: 'ios' | 'android';
    signal?: AbortSignal;
  } = {},
) {
  const invite = parseHubPairingUri(uri.trim(), options);
  const deviceIdentity = options.deviceIdentity ?? (await generateIdentity());
  const { channel, baseUrl } = openChannel(invite, deviceIdentity.id, options);
  const paired = await pairDevice({
    ...invite,
    deviceIdentity,
    channel,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.deviceName ? { deviceName: options.deviceName } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return {
    ...paired,
    deviceIdentity,
    hostName: invite.hostName,
    baseUrl,
    ...(invite.directUrl ? { directUrl: baseUrl } : { relayUrl: baseUrl }),
    ...(invite.tlsFingerprintSha256 ? { tlsFingerprintSha256: invite.tlsFingerprintSha256 } : {}),
  };
}

function gatewayError(error: unknown): never {
  if (error instanceof GatewayClientError) throw error;
  const { status, code } = (error ?? {}) as { status?: number; code?: string };
  // A host restart invalidates the RPC session without revoking the device.
  if (code === 'session_unknown')
    throw new GatewayClientError(503, code, 'E2EE session expired. Retry the request.', '');
  if (code === 'untrusted_device' || (status === 401 && !code))
    throw new GatewayClientError(401, 'device_revoked', 'device_revoked', '');
  if (status)
    throw new GatewayClientError(
      status,
      code ?? 'http_error',
      error instanceof Error ? error.message : 'E2EE request failed',
      '',
    );
  throw error;
}

export async function createHubAuthenticatedTransport(
  config: HubConnection,
  files: HubFileIO,
): Promise<MobileAuthenticatedTransport> {
  const { hostId, hostSignPublic, deviceIdentity, agentId } = config;
  const { channel: primary, baseUrl } = openChannel(config, deviceIdentity.id, config);
  const channels = [primary];
  for (const route of config.encryptedRoutes ?? []) {
    const endpoint =
      route.transport === 'hub'
        ? { relayUrl: route.relayUrl }
        : {
            directUrl: route.directUrl,
            ...(route.tlsFingerprintSha256
              ? { tlsFingerprintSha256: route.tlsFingerprintSha256 }
              : {}),
          };
    if (
      route.transport === 'hub'
        ? route.relayUrl === config.relayUrl
        : route.directUrl === config.directUrl
    )
      continue;
    channels.push(openChannel({ ...endpoint, hostId }, deviceIdentity.id, config).channel);
  }
  const channel = channels.length === 1 ? primary : createAutoChannel(channels);
  const secure = await createSecureTransport({
    channel,
    hostId,
    hostSignPublic,
    deviceIdentity,
    ...(agentId ? { agentId } : {}),
    syncMode: 'invalidate',
  }).catch(gatewayError);

  async function raw(
    input: RawRequest,
    options?: { signal?: AbortSignal | null; timeoutMs?: number },
  ): Promise<RawResponse> {
    if (!input.path.startsWith('/v1/')) throw new Error('Only /v1/ paths are supported');
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (options?.signal?.aborted) throw new Error('Request aborted');
    options?.signal?.addEventListener('abort', abort);
    const timeout = setTimeout(abort, options?.timeoutMs ?? 60000);
    try {
      const headers = new Headers(input.headers);
      headers.delete('Authorization');
      if (agentId) headers.set('X-Agent-Id', agentId);
      else headers.delete('X-Agent-Id');
      const entries: Record<string, string> = {};
      headers.forEach((value, key) => {
        entries[key] = value;
      });
      const result = await secure.requestRaw({ ...input, headers: entries }, controller.signal);
      if (result.status === 401)
        throw new GatewayClientError(401, 'device_revoked', 'device_revoked', '');
      return result;
    } catch (error) {
      return gatewayError(error);
    } finally {
      clearTimeout(timeout);
      options?.signal?.removeEventListener('abort', abort);
    }
  }

  // The SDK's HTTP adapter never contacts the relay directly. Its bearer placeholder is discarded.
  const encryptedFetch: typeof fetch = async (input, init) => {
    const request = typeof input === 'object' && 'url' in input ? input : undefined;
    const url = request?.url ?? String(input);
    if (!url.startsWith(baseUrl + '/v1/')) throw new Error('Invalid E2EE request origin');
    const method = init?.method ?? request?.method ?? 'GET';
    if (method !== 'GET' && method !== 'POST') throw new Error('Unsupported E2EE request method');
    const body = init?.body ?? (request && method === 'POST' ? await request.text() : undefined);
    if (body !== undefined && typeof body !== 'string')
      throw new Error('Use uploadFile for binary data');
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? request?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const result = await raw(
      {
        method,
        path: url.slice(baseUrl.length),
        headers,
        ...(body !== undefined ? { bodyText: body } : {}),
        responseType: 'text',
      },
      { signal: init?.signal ?? request?.signal ?? null },
    );
    return new Response(result.bodyText || null, {
      status: result.status,
      headers: result.headers,
    });
  };
  const connect = (options: SyncOptions) => secure.chat.connect!(options);
  const gateway = {
    ...createGatewayClient({
      baseUrl,
      token: '',
      fetch: encryptedFetch,
      ...(agentId ? { agentId } : {}),
    }),
    connect,
  };
  return {
    transportKind: config.directUrl ? 'direct-e2ee' : 'hub',
    baseUrl,
    gateway,
    fetch: encryptedFetch,
    connect,
    request: (path, method, body) => secure.chat.request(path, method, body).catch(gatewayError),
    close: secure.close,
    async uploadFile(path, fileUri, options) {
      if (options?.signal?.aborted) throw new Error('Request aborted');
      return raw(
        {
          path,
          method: 'POST',
          bodyBase64: await files.readBase64(fileUri),
          headers: { 'Content-Type': 'application/octet-stream', ...options?.headers },
          responseType: 'text',
        },
        options,
      );
    },
    async downloadFile(path, saveToFileUri, options) {
      const result = await raw({ path, method: 'GET', responseType: 'base64' }, options);
      if (result.status < 200 || result.status >= 300) return result;
      if (result.bodyBase64 === undefined) throw new Error('Missing attachment content');
      if (options?.signal?.aborted) throw new Error('Request aborted');
      await files.writeBase64(saveToFileUri, result.bodyBase64);
      return { status: result.status, headers: result.headers, savedFileUri: saveToFileUri };
    },
    fetchBinaryBase64(path, options) {
      return raw({ path, method: 'GET', responseType: 'base64' }, options);
    },
  };
}
