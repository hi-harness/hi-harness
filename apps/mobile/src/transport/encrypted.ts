import { File } from 'expo-file-system';
import type { HubPeerFactory } from '@hi-harness/secure-transport/client';
import {
  createMobileEncryptedTransport as createTransport,
  pairEncryptedMobileDevice as pair,
  type MobileEncryptedConnection,
} from './encrypted-core';
import { hubDebugEnabled, recordHubDiagnostic } from './hub-diagnostics';
import { ensureHubCryptoProvider } from './hub-crypto';
import { getNativeDirectTlsModule } from './direct-tls';
import { createDirectE2eeChannel } from './direct-tls-core';

const directChannel: NonNullable<MobileEncryptedConnection['directChannel']> = (...args) =>
  createDirectE2eeChannel(getNativeDirectTlsModule(), ...args);

const createHubPeer: HubPeerFactory = async (iceServers) => {
  const { RTCPeerConnection } = await import('react-native-webrtc');
  // The native adapter normalizes each server's URLs in place.
  return new RTCPeerConnection({ iceServers: iceServers.map((server) => ({ ...server })) });
};

export function pairEncryptedMobileDevice(uri: string, options?: Parameters<typeof pair>[1]) {
  ensureHubCryptoProvider();
  return pair(uri, { ...options, directChannel });
}

export async function createMobileEncryptedTransport(
  config: MobileEncryptedConnection,
  signal?: AbortSignal,
) {
  ensureHubCryptoProvider();
  const probe = config.relayUrl && config.agentId;
  const debug = probe && (await hubDebugEnabled());
  return createTransport(
    {
      ...config,
      // The unscoped login transport closes as soon as the agent list arrives.
      ...(probe ? { createHubPeer } : {}),
      ...(debug ? { onHubDiagnostic: recordHubDiagnostic } : {}),
      directChannel: (url, hostId, deviceId, pin) =>
        createDirectE2eeChannel(getNativeDirectTlsModule(), url, hostId, deviceId, pin, signal),
    },
    {
      readBase64: (uri) => new File(uri).base64(),
      async writeBase64(uri, data) {
        new File(uri).write(data, { encoding: 'base64' });
      },
    },
  );
}
