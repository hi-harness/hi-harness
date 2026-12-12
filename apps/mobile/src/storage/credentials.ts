import type { Identity } from '@hi-harness/secure-transport/client';
import * as SecureStore from 'expo-secure-store';

const KEY_PREFIX = 'hh.device.token.';

function tokenKey(profileId: string): string {
  // expo-secure-store restricts keys to [A-Za-z0-9._-]
  const safe = profileId.replace(/[^A-Za-z0-9._-]/g, '_');
  return `${KEY_PREFIX}${safe}`;
}

const SECURE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/**
 * Persist ONLY the opaque device session token in iOS Keychain / Android Keystore.
 * Passwords and single-use pairing codes must never be written to storage.
 */
export async function saveDeviceToken(profileId: string, token: string): Promise<void> {
  await SecureStore.setItemAsync(tokenKey(profileId), token, SECURE_OPTIONS);
}

export async function loadDeviceToken(profileId: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(tokenKey(profileId), SECURE_OPTIONS);
  } catch {
    return null;
  }
}

export async function deleteDeviceToken(profileId: string): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(tokenKey(profileId), SECURE_OPTIONS);
  } catch {
    // Best-effort cleanup
  }
}

// Escape the escape character too so distinct profile IDs never share a Keychain entry.
function identityKey(profileId: string) {
  return (
    'hh.hub.identity.' +
    profileId.replace(/[^A-Za-z0-9.-]/g, (c) => '_' + c.charCodeAt(0).toString(16).padStart(4, '0'))
  );
}
export async function saveHubDeviceIdentity(profileId: string, identity: Identity) {
  await SecureStore.setItemAsync(identityKey(profileId), JSON.stringify(identity), SECURE_OPTIONS);
}
export async function loadHubDeviceIdentity(profileId: string): Promise<Identity | null> {
  const text = await SecureStore.getItemAsync(identityKey(profileId), SECURE_OPTIONS);
  return text ? (JSON.parse(text) as Identity) : null;
}
export async function deleteHubDeviceIdentity(profileId: string) {
  await SecureStore.deleteItemAsync(identityKey(profileId), SECURE_OPTIONS);
}
