import { File } from 'expo-file-system';
import {
  createMobileEncryptedTransport as createTransport,
  pairEncryptedMobileDevice as pair,
  type MobileEncryptedConnection,
} from './encrypted-core';
import { ensureHubCryptoProvider } from './hub-crypto';
import { getNativeDirectTlsModule } from './direct-tls';
import { createDirectE2eeChannel } from './direct-tls-core';

const directChannel: NonNullable<MobileEncryptedConnection['directChannel']> = (...args) =>
  createDirectE2eeChannel(getNativeDirectTlsModule(), ...args);

export function pairEncryptedMobileDevice(uri: string, options?: Parameters<typeof pair>[1]) {
  ensureHubCryptoProvider();
  return pair(uri, { ...options, directChannel });
}

export function createMobileEncryptedTransport(config: MobileEncryptedConnection) {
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
