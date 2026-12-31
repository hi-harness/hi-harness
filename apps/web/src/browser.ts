import { createDeviceClient } from '@hi-harness/client-sdk';
import {
  createEncryptedTransport,
  createHubRelayChannel,
  generateBrowserIdentity,
  pairEncryptedDevice,
  bindEncryptedProfile,
  profileIdFor,
  type BrowserIdentity,
  type EncryptedProfile,
  type HubPeerFactory,
} from '@hi-harness/secure-transport/client';
import { deviceProfile, rememberName } from './device-info.js';

export type Host = EncryptedProfile & {
  identity: BrowserIdentity;
  hostName: string;
  directUrl?: string;
  relayUrl?: string;
  tlsFingerprintSha256?: string;
};
export type Connection = Awaited<ReturnType<typeof createEncryptedTransport>>;

// The browser enforces its own CA trust store. The shared handshake verifies
// the Runtime signing key on every route, including behind a TLS proxy.
const browser = {
  allowInsecureLoopbackHttp:
    typeof location === 'undefined' ||
    ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname),
  directChannel: (directUrl: string, hostId: string, deviceId: string) =>
    createHubRelayChannel({ directUrl, hostId, deviceId }),
};

const createHubPeer: HubPeerFactory = async (iceServers) => new RTCPeerConnection({ iceServers });

export async function openConnection(
  value: string | Host,
  saved: readonly Host[],
  name?: string,
  { forceHubRelay = false }: { forceHubRelay?: boolean } = {},
) {
  const profile = deviceProfile(name);
  const identity = typeof value === 'string' ? await generateBrowserIdentity() : value.identity;
  if (identity.signingKey.extractable || (typeof value !== 'string' && value.keyId !== identity.id))
    throw Error('invalid_device_key');
  const candidate =
    typeof value === 'string'
      ? await pairEncryptedDevice(value, {
          ...browser,
          deviceIdentity: identity,
          platform: 'web',
          ...profile,
        })
      : value;
  const relayUrl = 'relayUrl' in candidate ? candidate.relayUrl : undefined;
  const connection = await createEncryptedTransport({
    ...candidate,
    ...browser,
    ...(relayUrl ? { forceHubRelay } : {}),
    ...(relayUrl && typeof RTCPeerConnection === 'function' ? { createHubPeer } : {}),
    deviceIdentity: identity,
  });
  try {
    const session = await createDeviceClient(connection).session();
    const current = saved.find(
      (p) => p.profileId === profileIdFor(session.runtimeId ?? '', session.account.accountId),
    );
    const verified = bindEncryptedProfile(candidate, session, current, browser);
    connection.addRoutes(verified.encryptedRoutes);
    const { hostName, tlsFingerprintSha256 } = candidate;
    const directUrl = 'directUrl' in candidate ? candidate.directUrl : undefined;
    const host: Host = {
      ...verified,
      identity,
      hostName,
      ...(directUrl ? { directUrl } : {}),
      ...(relayUrl ? { relayUrl } : {}),
      ...(tlsFingerprintSha256 ? { tlsFingerprintSha256 } : {}),
    };
    if (typeof value === 'string') rememberName(profile.deviceName);
    return { host, connection };
  } catch (error) {
    connection.close();
    throw error;
  }
}
