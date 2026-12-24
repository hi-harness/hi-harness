import { setCryptoProvider, type RawCryptoProvider } from '@hi-harness/secure-transport/client';

interface HhHubCrypto extends RawCryptoProvider {
  pairingCameraLens?(): string | null;
  detectQrFromImageUri?(imageUri: string): Promise<string | null>;
}

let native: HhHubCrypto | undefined;

export function ensureHubCryptoProvider() {
  // Expo installs native modules before app startup. Leave WebCrypto alone in Node and Web.
  if (native) return;
  const module = globalThis.expo?.modules?.HhHubCrypto as HhHubCrypto | undefined;
  if (module) {
    setCryptoProvider(module);
    native = module;
  }
}

export async function detectQrFromImageUri(imageUri: string) {
  ensureHubCryptoProvider();
  if (!native) return null;
  if (native.detectQrFromImageUri) return native.detectQrFromImageUri(imageUri);
  const { scanFromURLAsync } = await import('expo-camera');
  return (await scanFromURLAsync(imageUri, ['qr']))[0]?.data ?? null;
}

export function pairingCameraLens() {
  ensureHubCryptoProvider();
  return native?.pairingCameraLens?.() ?? undefined;
}
