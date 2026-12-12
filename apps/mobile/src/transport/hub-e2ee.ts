import { File } from 'expo-file-system';
import {
  createHubAuthenticatedTransport as createTransport,
  pairHubWithUri as pair,
  type HubConnection,
} from './hub-e2ee-core';
import { ensureHubCryptoProvider } from './hub-crypto';
import { getNativeDirectTlsModule } from './direct-tls';
import { createDirectE2eeChannel } from './direct-tls-core';

const directChannel: NonNullable<HubConnection['directChannel']> = (...args) =>
  createDirectE2eeChannel(getNativeDirectTlsModule(), ...args);

export function pairHubWithUri(uri: string, options?: Parameters<typeof pair>[1]) {
  ensureHubCryptoProvider();
  return pair(uri, { ...options, directChannel });
}

export function createHubAuthenticatedTransport(config: HubConnection) {
  ensureHubCryptoProvider();
  return createTransport(
    { ...config, directChannel },
    {
      readBase64: (uri) => new File(uri).base64(),
      async writeBase64(uri, data) {
        new File(uri).write(data, { encoding: 'base64' });
      },
    },
  );
}
