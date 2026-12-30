import type { EncryptedRoute } from '@hi-harness/contracts';
import { parsePairingUri } from '@hi-harness/client-sdk';
import { fromBase64Url, toBase64Url } from './crypto.js';
const SPKI_FP_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export interface HubPairingInvite {
  v: 1;
  transport: 'hub' | 'direct-e2ee';
  hostId: string;
  hostName: string;
  hostSignPublic: string;
  hostDhPublic: string;
  pairCode: string;
  relayUrl?: string;
  directUrl?: string;
  tlsFingerprintSha256?: string;
  expiresAt: string;
}
export interface RelayPolicy {
  allowInsecureLoopbackHttp?: boolean;
}
export function relayOrigin(value: string, policy: RelayPolicy = {}) {
  if (typeof value !== 'string' || !/^(https?|wss?):\/\/[^\s/@?#\\]+\/?$/.test(value))
    throw new Error('invalid_relay_origin');
  const url = new URL(value);
  if (
    url.protocol !== 'https:' &&
    url.protocol !== 'wss:' &&
    !(
      policy.allowInsecureLoopbackHttp && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    )
  )
    throw new Error('insecure_relay_origin');
  return url.origin;
}
function validateRoute(
  input: Pick<HubPairingInvite, 'transport' | 'directUrl' | 'relayUrl' | 'tlsFingerprintSha256'>,
  policy: RelayPolicy,
) {
  if (input.transport === 'hub') {
    if (input.directUrl !== undefined || input.tlsFingerprintSha256 !== undefined)
      throw new Error('invalid_transport');
    relayOrigin(input.relayUrl ?? '', policy);
  } else if (input.transport === 'direct-e2ee') {
    if (input.relayUrl !== undefined || !relayOrigin(input.directUrl ?? '').startsWith('https://'))
      throw new Error('invalid_direct_origin');
    const pin = input.tlsFingerprintSha256;
    if (
      pin !== undefined &&
      (typeof pin !== 'string' ||
        !SPKI_FP_PATTERN.test(pin) ||
        toBase64Url(fromBase64Url(pin)) !== pin)
    )
      throw new Error('invalid_tls_fingerprint');
  } else throw new Error('invalid_transport');
}

// An advertised alternative can be unusable under a client's stricter local TLS policy.
// Discard it independently of the authenticated connection and never carry extra fields to storage.
export function encryptedRoutes(value: unknown, policy: RelayPolicy = {}): EncryptedRoute[] {
  if (!Array.isArray(value)) return [];
  const routes = new Map<string, EncryptedRoute>();
  for (const input of value.slice(0, 32)) {
    try {
      validateRoute(input, policy);
    } catch {
      continue;
    }
    if (input.transport === 'hub')
      routes.set('hub:' + input.relayUrl, { transport: 'hub', relayUrl: input.relayUrl });
    else
      routes.set('direct:' + input.directUrl, {
        transport: 'direct-e2ee',
        directUrl: input.directUrl,
        ...(input.tlsFingerprintSha256 ? { tlsFingerprintSha256: input.tlsFingerprintSha256 } : {}),
      });
  }
  return [...routes.values()];
}

function validate(input: HubPairingInvite, policy: RelayPolicy) {
  if (
    input?.v !== 1 ||
    typeof input.hostId !== 'string' ||
    !/^[a-f0-9]{24}$/.test(input.hostId) ||
    typeof input.hostName !== 'string' ||
    !input.hostName.trim() ||
    input.hostName.length > 64 ||
    /[\x00-\x1f]/.test(input.hostName)
  )
    throw new Error('invalid_host');
  for (const [key, size] of [
    [input.hostSignPublic, 32],
    [input.hostDhPublic, 32],
    [input.pairCode, 24],
  ] as const) {
    const bytes = fromBase64Url(key);
    if (bytes.length !== size || toBase64Url(bytes) !== key)
      throw new Error('invalid_pairing_material');
  }
  if (
    typeof input.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(input.expiresAt)) ||
    new Date(input.expiresAt).toISOString() !== input.expiresAt ||
    Date.parse(input.expiresAt) <= Date.now()
  )
    throw new Error('invalid_or_expired_invite');
  validateRoute(input, policy);
  const {
    v,
    transport,
    hostId,
    hostName,
    hostSignPublic,
    hostDhPublic,
    pairCode,
    relayUrl,
    directUrl,
    tlsFingerprintSha256,
    expiresAt,
  } = input;
  const invite: HubPairingInvite = {
    v,
    transport,
    hostId,
    hostName,
    hostSignPublic,
    hostDhPublic,
    pairCode,
    ...(relayUrl ? { relayUrl } : {}),
    ...(directUrl ? { directUrl } : {}),
    ...(tlsFingerprintSha256 ? { tlsFingerprintSha256 } : {}),
    expiresAt,
  };
  if (Object.keys(input).length !== Object.keys(invite).length)
    throw new Error('unexpected_invite_field');
  return invite;
}
export function formatHubPairingUri(input: HubPairingInvite, policy: RelayPolicy = {}) {
  const validated = validate(input, policy);
  return 'hhpair://v1?d=' + toBase64Url(new TextEncoder().encode(JSON.stringify(validated)));
}

const nativeTicket = /^hhpair:\/\/v1\?d=([a-zA-Z0-9_-]{1,8192})$/;
const webTicket = /^(https:\/\/[^\s/@?#\\]+)(?:\/[^\s?#\\]*)?#\/pair\?d=([a-zA-Z0-9_-]{1,8192})$/;

// Recognize both Phase 1 and encrypted invitations at the OS boundary.
export function isPairingLink(uri: string) {
  return nativeTicket.test(uri) || webTicket.test(uri);
}

function readInvite(uri: string) {
  if (uri.startsWith('#/pair?d=')) uri = 'hhpair://v1' + uri.slice(6);
  const match = webTicket.exec(uri);
  if (match?.[1]) relayOrigin(match[1]);
  const data = match?.[2] ?? nativeTicket.exec(uri)?.[1];
  if (!data) throw new Error('invalid_pairing_uri');
  const bytes = fromBase64Url(data);
  if (toBase64Url(bytes) !== data) throw new Error('invalid_pairing_uri');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('invalid_pairing_uri');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== raw)
    throw new Error('invalid_pairing_uri');
  return value;
}

export function parseHubPairingUri(uri: string, policy: RelayPolicy = {}): HubPairingInvite {
  return validate(readInvite(uri.trim()), policy);
}

// Only the original direct TLS format omits the transport discriminator.
// Never retry an invalid E2EE payload through the Phase 1 parser.
export function parseMobilePairingUri(uri: string) {
  const trimmed = uri.trim();
  const value = readInvite(trimmed);
  if (
    nativeTicket.test(trimmed) &&
    !Object.hasOwn(value, 'transport') &&
    Object.hasOwn(value, 'rid')
  )
    return parsePairingUri(trimmed);
  return validate(value, {});
}
