import { fromBase64Url, toBase64Url } from './crypto.ts';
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
const nativeTicket = /^hhpair:\/\/v1\?d=([a-zA-Z0-9_-]{1,8192})$/;
const webTicket = /^(https:\/\/[^\s/@?#\\]+)(?:\/[^\s?#\\]*)?#\/pair\?d=([a-zA-Z0-9_-]{1,8192})$/;

function readInvite(uri: string) {
  const match = webTicket.exec(uri);
  if (match?.[1]) relayOrigin(match[1]);
  const data =
    match?.[2] ??
    nativeTicket.exec(uri)?.[1] ??
    /^#\/pair\?d=([a-zA-Z0-9_-]{1,8192})$/.exec(uri)?.[1];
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

export function parseHubPairingUri(uri: string): HubPairingInvite {
  return validate(readInvite(uri.trim()), { allowInsecureLoopbackHttp: true });
}
