import {
  createEncryptedTransport,
  generateIdentity,
  pairEncryptedDevice,
  type Identity,
  type EncryptedConnection,
} from '@hi-harness/secure-transport/client';
import type { MobileAuthenticatedTransport } from './direct-tls-core';
export interface MobileFileIO {
  readBase64(uri: string): Promise<string>;
  writeBase64(uri: string, data: string): Promise<void>;
}
export type MobileEncryptedConnection = Omit<EncryptedConnection, 'encryptedRoutes'> & {
  deviceIdentity: Identity;
};
export async function pairEncryptedMobileDevice(
  uri: string,
  options: Omit<Parameters<typeof pairEncryptedDevice>[1], 'deviceIdentity'> & {
    deviceIdentity?: Identity;
  } = {},
) {
  return pairEncryptedDevice(uri, {
    ...options,
    deviceIdentity: options.deviceIdentity ?? (await generateIdentity()),
  });
}
export async function createMobileEncryptedTransport(
  config: MobileEncryptedConnection,
  files: MobileFileIO,
): Promise<MobileAuthenticatedTransport> {
  // A saved login selects its endpoint for both RPC and sync, including reconnects.
  // Never use advertised routes behind the user's selected method.
  const shared = await createEncryptedTransport({ ...config, encryptedRoutes: [] });
  const { raw } = shared;
  return {
    ...shared,
    get transportKind() {
      return shared.transportKind;
    },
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
