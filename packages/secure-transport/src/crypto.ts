type Crypto = typeof globalThis.crypto;
type CryptoKey = Awaited<ReturnType<Crypto['subtle']['deriveKey']>>;
type JsonWebKey = {
  kty?: string;
  crv?: string;
  x?: string;
  d?: string;
  key_ops?: string[];
  ext?: boolean;
};
type BufferSource = Uint8Array<ArrayBuffer> | ArrayBuffer;
export interface PublicIdentity {
  id: string;
  signPublic: string;
  dhPublic: string;
}
export interface Identity extends PublicIdentity {
  v: 1;
  signPrivateJwk: JsonWebKey;
  dhPrivateJwk: JsonWebKey;
}
export type BrowserIdentity = PublicIdentity & { v: 1; signingKey: CryptoKey };
export type DeviceIdentity = Identity | BrowserIdentity;
export interface PairRequest {
  v: 1;
  type: 'pair_req';
  hostId: string;
  ephPub: string;
  iv: string;
  ciphertext: string;
}
export interface PairAck extends Omit<PairRequest, 'type' | 'ephPub'> {
  type: 'pair_ack';
}
export interface ClientHello {
  v: 1;
  type: 'client_hello';
  hostId: string;
  deviceId: string;
  ephPubC: string;
  nonceC: string;
  ts: number;
  sigC: string;
}
export interface ServerHello {
  // Untrusted capability hint. ICE configuration only travels inside an authenticated stream.
  pathVersion?: 1;
  v: 1;
  type: 'server_hello';
  hostId: string;
  deviceId: string;
  ephPubS: string;
  nonceS: string;
  sessionId: string;
  sigS: string;
}
export interface Header {
  v: 1;
  type: 'rpc_req' | 'rpc_res' | 'sync_frame';
  sessionId: string;
  hostId: string;
  deviceId: string;
  direction: 'c2s' | 's2c';
  seq: number;
}
export interface Envelope extends Header {
  ciphertext: string;
}
export type Frame =
  | PairRequest
  | PairAck
  | ClientHello
  | ServerHello
  | Envelope
  | { type: 'error'; code: string; message: string };
export interface Session {
  sessionId: string;
  keys: { c2sKey: Key; s2cKey: Key };
}
type Key = CryptoKey | string;
interface RawKeyPair {
  publicKeyBase64Url: string;
  privateKeyBase64Url: string;
}

/** Byte strings use unpadded base64url. AES-GCM appends the 16-byte tag to the ciphertext. */
export interface RawCryptoProvider {
  generateEd25519KeyPair(): Promise<RawKeyPair>;
  ed25519Sign(seed: string, data: string): Promise<string>;
  ed25519Verify(publicKey: string, data: string, signature: string): Promise<boolean>;
  generateX25519KeyPair(): Promise<RawKeyPair>;
  x25519DeriveSharedSecret(privateKey: string, peer: string): Promise<string>;
  hkdfSha256(ikm: string, salt: string, info: string, length: number): Promise<string>;
  sha256(data: string): Promise<string>;
  aesGcmEncryptBytes?(
    key: string,
    iv: string,
    plaintext: Uint8Array<ArrayBuffer>,
    aad: string,
  ): Promise<Uint8Array>;
  aesGcmEncrypt(key: string, iv: string, plaintext: string, aad: string): Promise<string>;
  aesGcmDecrypt(key: string, iv: string, ciphertext: string, aad: string): Promise<string>;
  randomBytes(length: number): string;
}

type WebCryptoProvider = Pick<Crypto, 'subtle' | 'getRandomValues'>;
export type CryptoProvider = WebCryptoProvider | RawCryptoProvider;
let web: WebCryptoProvider | undefined;
let raw: RawCryptoProvider | undefined;
// Expo's JSI host objects can report arbitrary properties as present with the 'in' operator.
function isRawProvider(crypto: CryptoProvider): crypto is RawCryptoProvider {
  return typeof (crypto as Partial<RawCryptoProvider>).generateEd25519KeyPair === 'function';
}

/** Configure once before creating any identities or sessions. */
export function setCryptoProvider(crypto: CryptoProvider | undefined) {
  if (crypto && isRawProvider(crypto)) {
    raw = crypto;
    web = undefined;
  } else {
    raw = undefined;
    web = crypto;
  }
}
function rawProvider() {
  if (!raw) throw new Error('Raw crypto provider unavailable');
  return raw;
}
function cryptoProvider() {
  const crypto = web ?? globalThis.crypto;
  if (!crypto?.subtle || typeof crypto.getRandomValues !== 'function')
    throw new Error(
      'Hub E2EE requires WebCrypto or a native provider. Call setCryptoProvider() before pairing or connecting.',
    );
  return crypto;
}
function subtle() {
  return cryptoProvider().subtle;
}

let utf8Encoder: TextEncoder | undefined;
let utf8Decoder: TextDecoder | undefined;
function encode(text: string) {
  return (utf8Encoder ??= new TextEncoder()).encode(text);
}
function decode(data: BufferSource) {
  return (utf8Decoder ??= new TextDecoder()).decode(data);
}

// Hermes may provide neither Buffer nor the browser atob/btoa globals.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
export function toBase64Url(bytes: Uint8Array | ArrayBuffer) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== 'undefined') return Buffer.from(u8).toString('base64url');
  let output = '';
  let buffer = 0,
    bits = 0;
  for (const byte of u8) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      output += alphabet[(buffer >>> bits) & 63];
    }
  }
  if (bits) output += alphabet[(buffer << (6 - bits)) & 63];
  return output;
}

export function fromBase64Url(str: string) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str) || str.length % 4 === 1)
    throw new Error('Expected base64url string');
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(str, 'base64url'));
  const out = new Uint8Array(Math.floor((str.length * 3) / 4));
  let index = 0,
    buffer = 0,
    bits = 0;
  for (const char of str) {
    buffer = (buffer << 6) | alphabet.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = buffer >>> bits;
    }
  }
  return out;
}

export function randomBytes(length: number) {
  if (length === 0) return new Uint8Array(0);
  if (raw) {
    const bytes = fromBase64Url(raw.randomBytes(length));
    if (bytes.length !== length) throw new Error('Invalid random byte count');
    return bytes;
  }
  const bytes = new Uint8Array(length);
  cryptoProvider().getRandomValues(bytes);
  return bytes;
}

export async function sha256Hex(bytes: BufferSource) {
  const digest = raw
    ? fromBase64Url(await raw.sha256(toBase64Url(bytes)))
    : await subtle().digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function computeIdentityId(signPublicBase64Url: string) {
  return (await sha256Hex(fromBase64Url(signPublicBase64Url))).slice(0, 24);
}

async function identityKeyPair(crv: 'Ed25519' | 'X25519') {
  const signing = crv === 'Ed25519';
  if (raw) {
    const { publicKeyBase64Url: x, privateKeyBase64Url: d } = await (signing
      ? raw.generateEd25519KeyPair()
      : raw.generateX25519KeyPair());
    const jwk: JsonWebKey = {
      kty: 'OKP',
      crv,
      x,
      d,
      ext: true,
      key_ops: [signing ? 'sign' : 'deriveBits'],
    };
    return { publicKey: x, jwk };
  }
  const pair = (await subtle().generateKey(
    crv,
    true,
    signing ? ['sign', 'verify'] : ['deriveBits'],
  )) as CryptoKeyPair;
  return {
    publicKey: toBase64Url(await subtle().exportKey('raw', pair.publicKey)),
    jwk: await subtle().exportKey('jwk', pair.privateKey),
  };
}

/** Generate a persistent Ed25519 (signing) + X25519 (key agreement) identity. */
export async function generateIdentity(): Promise<Identity> {
  const { publicKey: signPublic, jwk: signPrivateJwk } = await identityKeyPair('Ed25519');
  const { publicKey: dhPublic, jwk: dhPrivateJwk } = await identityKeyPair('X25519');
  const id = await computeIdentityId(signPublic);
  return { v: 1, id, signPublic, dhPublic, signPrivateJwk, dhPrivateJwk };
}

// Browsers can persist CryptoKey directly in IndexedDB. The signing key never leaves WebCrypto.
export async function generateBrowserIdentity(): Promise<BrowserIdentity> {
  const signing = (await subtle().generateKey('Ed25519', false, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const dh = (await subtle().generateKey('X25519', false, ['deriveBits'])) as CryptoKeyPair;
  const signPublic = toBase64Url(await subtle().exportKey('raw', signing.publicKey));
  return {
    v: 1 as const,
    id: await computeIdentityId(signPublic),
    signPublic,
    dhPublic: toBase64Url(await subtle().exportKey('raw', dh.publicKey)),
    signingKey: signing.privateKey,
  };
}

function privateBytes(jwk: JsonWebKey, curve: 'Ed25519' | 'X25519') {
  if (jwk.kty !== 'OKP' || jwk.crv !== curve || !jwk.d || fromBase64Url(jwk.d).length !== 32)
    throw new Error('Invalid private key');
  return jwk.d;
}

async function sign(identity: DeviceIdentity, message: string) {
  const data = encode(message);
  if ('signingKey' in identity)
    return toBase64Url(await subtle().sign('Ed25519', identity.signingKey, data));
  const jwk = identity.signPrivateJwk;
  if (raw) return raw.ed25519Sign(privateBytes(jwk, 'Ed25519'), toBase64Url(data));
  const key = await subtle().importKey('jwk', jwk, 'Ed25519', false, ['sign']);
  return toBase64Url(await subtle().sign('Ed25519', key, data));
}

async function verify(publicKey: string, signature: string, message: string) {
  const data = encode(message);
  if (raw) return raw.ed25519Verify(publicKey, toBase64Url(data), signature);
  const key = await subtle().importKey('raw', fromBase64Url(publicKey), 'Ed25519', false, [
    'verify',
  ]);
  return subtle().verify('Ed25519', key, fromBase64Url(signature), data);
}

async function ephemeralKeyPair() {
  if (raw) {
    const { publicKeyBase64Url, privateKeyBase64Url } = await raw.generateX25519KeyPair();
    return { publicKey: publicKeyBase64Url, privateKey: privateKeyBase64Url };
  }
  const pair = (await subtle().generateKey('X25519', false, ['deriveBits'])) as CryptoKeyPair;
  return {
    publicKey: toBase64Url(await subtle().exportKey('raw', pair.publicKey)),
    privateKey: pair.privateKey,
  };
}

async function importDhPrivate(jwk: JsonWebKey) {
  if (raw) return privateBytes(jwk, 'X25519');
  return subtle().importKey('jwk', jwk, 'X25519', false, ['deriveBits']);
}

async function sharedSecret(privateKey: Key, peer: string) {
  if (typeof privateKey === 'string')
    return rawProvider().x25519DeriveSharedSecret(privateKey, peer);
  const publicKey = await subtle().importKey('raw', fromBase64Url(peer), 'X25519', false, []);
  return subtle().deriveBits({ name: 'X25519', public: publicKey }, privateKey, 256);
}

async function encrypt(key: Key, iv: BufferSource, aad: BufferSource, payload: BufferSource) {
  if (typeof key === 'string')
    return rawProvider().aesGcmEncrypt(
      key,
      toBase64Url(iv),
      toBase64Url(payload),
      toBase64Url(aad),
    );
  return toBase64Url(
    await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, payload),
  );
}

async function decrypt(key: Key, iv: string | BufferSource, aad: BufferSource, ciphertext: string) {
  if (typeof key === 'string')
    return fromBase64Url(
      await rawProvider().aesGcmDecrypt(
        key,
        typeof iv === 'string' ? iv : toBase64Url(iv),
        ciphertext,
        toBase64Url(aad),
      ),
    );
  return subtle().decrypt(
    { name: 'AES-GCM', iv: typeof iv === 'string' ? fromBase64Url(iv) : iv, additionalData: aad },
    key,
    fromBase64Url(ciphertext),
  );
}

async function deriveAesKeyFromShared(
  sharedBits: ArrayBuffer | string,
  saltBytes: BufferSource,
  infoString: string,
) {
  if (typeof sharedBits === 'string')
    return rawProvider().hkdfSha256(
      sharedBits,
      toBase64Url(saltBytes),
      toBase64Url(encode(infoString)),
      32,
    );
  const hkdfBase = await subtle().importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes,
      info: encode(infoString),
    },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function deriveSessionKeys({
  myEphPrivateKey,
  peerEphPublicBase64Url,
  nonceC,
  nonceS,
  hostId,
  deviceId,
  sessionId,
}: {
  myEphPrivateKey: Key;
  peerEphPublicBase64Url: string;
  nonceC: string;
  nonceS: string;
  hostId: string;
  deviceId: string;
  sessionId: string;
}): Promise<Session['keys']> {
  const shared = await sharedSecret(myEphPrivateKey, peerEphPublicBase64Url);
  const salt = encode(`${nonceC}|${nonceS}`);
  const prefix = `hh-e2ee-v1|${hostId}|${deviceId}|${sessionId}`;
  const [c2sKey, s2cKey] = await Promise.all([
    deriveAesKeyFromShared(shared, salt, `${prefix}|c2s`),
    deriveAesKeyFromShared(shared, salt, `${prefix}|s2c`),
  ]);
  return { c2sKey, s2cKey };
}

export function cleanLabel(value: unknown) {
  return typeof value === 'string'
    ? value
        .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
        .trim()
        .slice(0, 64)
        .replace(/[\ud800-\udbff]$/, '')
    : '';
}

/** Seal a pairing request so even an untrusted Hub cannot read pairCode or device info. */
export async function sealPairingRequest({
  hostId,
  hostDhPublic,
  pairCode,
  deviceIdentity,
  deviceName = 'Unknown Device',
  deviceModel,
  platform,
}: {
  hostId: string;
  hostDhPublic: string;
  pairCode: string;
  deviceIdentity: DeviceIdentity;
  deviceName?: string;
  deviceModel?: string;
  platform?: 'ios' | 'android' | 'web' | 'desktop';
}): Promise<{ envelope: PairRequest; ephPrivateKey: Key }> {
  const eph = await ephemeralKeyPair();
  const ephPub = eph.publicKey;
  deviceName = cleanLabel(deviceName) || 'Unknown Device';
  deviceModel = cleanLabel(deviceModel);
  const canonical = `pair-v1|${hostId}|${pairCode}|${deviceIdentity.id}|${deviceIdentity.signPublic}|${deviceIdentity.dhPublic}|${deviceName}`;
  const sig = await sign(deviceIdentity, canonical);

  const shared = await sharedSecret(eph.privateKey, hostDhPublic);
  const key = await deriveAesKeyFromShared(shared, encode('hh-pair-req-v1'), `${hostId}|${ephPub}`);
  const iv = randomBytes(12);
  const aad = encode(`hh-pair-req|${hostId}|${ephPub}`);
  const payload = encode(
    JSON.stringify({
      pairCode,
      deviceId: deviceIdentity.id,
      deviceSignPublic: deviceIdentity.signPublic,
      deviceDhPublic: deviceIdentity.dhPublic,
      deviceName,
      ...(platform ? { platform } : {}),
      ...(deviceModel ? { deviceModel } : {}),
      sig,
    }),
  );
  const ciphertext = await encrypt(key, iv, aad, payload);
  return {
    envelope: {
      v: 1 as const,
      type: 'pair_req' as const,
      hostId,
      ephPub,
      iv: toBase64Url(iv),
      ciphertext,
    },
    ephPrivateKey: eph.privateKey,
  };
}

export async function openPairingRequest({
  hostIdentity,
  envelope,
}: {
  hostIdentity: Identity;
  envelope: PairRequest;
}) {
  if (envelope?.v !== 1 || envelope?.type !== 'pair_req' || envelope.hostId !== hostIdentity.id) {
    throw new Error('invalid_pairing_envelope');
  }
  const hostDhPriv = await importDhPrivate(hostIdentity.dhPrivateJwk);
  const shared = await sharedSecret(hostDhPriv, envelope.ephPub);
  const key = await deriveAesKeyFromShared(
    shared,
    encode('hh-pair-req-v1'),
    `${hostIdentity.id}|${envelope.ephPub}`,
  );
  const aad = encode(`hh-pair-req|${hostIdentity.id}|${envelope.ephPub}`);
  const plain = await decrypt(key, envelope.iv, aad, envelope.ciphertext);
  const data = JSON.parse(decode(plain)) as {
    deviceSignPublic: string;
    deviceDhPublic: string;
    deviceName: string;
    deviceModel?: string;
    platform?: 'ios' | 'android' | 'web' | 'desktop';
    deviceId: string;
    pairCode: string;
    sig: string;
  };
  if (
    (data.platform !== undefined &&
      !['ios', 'android', 'desktop', 'web'].includes(data.platform)) ||
    typeof data.deviceName !== 'string' ||
    typeof data.pairCode !== 'string' ||
    fromBase64Url(data.deviceDhPublic).length !== 32
  )
    throw new Error('invalid_pairing_request');
  const expectedId = await computeIdentityId(data.deviceSignPublic);
  if (expectedId !== data.deviceId) throw new Error('device_id_mismatch');
  const canonical = `pair-v1|${hostIdentity.id}|${data.pairCode}|${data.deviceId}|${data.deviceSignPublic}|${data.deviceDhPublic}|${data.deviceName}`;
  const valid = await verify(data.deviceSignPublic, data.sig, canonical);
  if (!valid) throw new Error('invalid_device_signature');
  return {
    ...data,
    deviceName: cleanLabel(data.deviceName) || 'Unknown Device',
    deviceModel: cleanLabel(data.deviceModel),
    clientEphPub: envelope.ephPub,
  };
}

export async function sealPairingAck({
  hostIdentity,
  clientEphPub,
  deviceId,
  ok,
  error,
}: {
  hostIdentity: Identity;
  clientEphPub: string;
  deviceId: string;
  ok: boolean;
  error?: string;
}) {
  const hostDhPriv = await importDhPrivate(hostIdentity.dhPrivateJwk);
  const shared = await sharedSecret(hostDhPriv, clientEphPub);
  const key = await deriveAesKeyFromShared(
    shared,
    encode('hh-pair-ack-v1'),
    `${hostIdentity.id}|${clientEphPub}`,
  );
  const canonical = `pair-ack-v1|${hostIdentity.id}|${deviceId}|${ok ? '1' : '0'}|${error ?? ''}`;
  const sig = await sign(hostIdentity, canonical);
  const iv = randomBytes(12);
  const aad = encode(`hh-pair-ack|${hostIdentity.id}|${clientEphPub}`);
  const ciphertext = await encrypt(
    key,
    iv,
    aad,
    encode(
      JSON.stringify({
        hostId: hostIdentity.id,
        deviceId,
        ok: Boolean(ok),
        error: error ?? null,
        sig,
      }),
    ),
  );
  return {
    v: 1 as const,
    type: 'pair_ack' as const,
    hostId: hostIdentity.id,
    iv: toBase64Url(iv),
    ciphertext,
  };
}

export async function openPairingAck({
  hostId,
  hostSignPublic,
  hostDhPublic,
  ephPrivateKey,
  ephPub,
  envelope,
}: {
  hostId: string;
  hostSignPublic: string;
  hostDhPublic: string;
  ephPrivateKey: Key;
  ephPub: string;
  envelope: PairAck;
}) {
  if (envelope?.v !== 1 || envelope?.type !== 'pair_ack' || envelope.hostId !== hostId) {
    throw new Error('invalid_pairing_ack');
  }
  const shared = await sharedSecret(ephPrivateKey, hostDhPublic);
  const key = await deriveAesKeyFromShared(shared, encode('hh-pair-ack-v1'), `${hostId}|${ephPub}`);
  const aad = encode(`hh-pair-ack|${hostId}|${ephPub}`);
  const plain = await decrypt(key, envelope.iv, aad, envelope.ciphertext);
  const data = JSON.parse(decode(plain)) as {
    hostId: string;
    deviceId: string;
    ok: boolean;
    error: string | null;
    sig: string;
  };
  if (data.hostId !== hostId || typeof data.ok !== 'boolean')
    throw new Error('invalid_pairing_ack');
  const canonical = `pair-ack-v1|${hostId}|${data.deviceId}|${data.ok ? '1' : '0'}|${data.error ?? ''}`;
  const valid = await verify(hostSignPublic, data.sig, canonical);
  if (!valid) throw new Error('invalid_host_signature');
  return data;
}

/** Step 1 of PFS E2EE handshake: client creates signed ClientHello. */
export async function createClientHello({
  deviceIdentity,
  hostId,
}: {
  deviceIdentity: DeviceIdentity;
  hostId: string;
}): Promise<{
  message: ClientHello;
  state: { ephPrivateKey: Key; ephPubC: string; nonceC: string };
}> {
  const eph = await ephemeralKeyPair();
  const ephPubC = eph.publicKey;
  const nonceC = toBase64Url(randomBytes(16));
  const ts = Date.now();
  const canonical = `hello-c-v1|${hostId}|${deviceIdentity.id}|${ephPubC}|${nonceC}|${ts}`;
  const sigC = await sign(deviceIdentity, canonical);
  return {
    message: {
      v: 1 as const,
      type: 'client_hello' as const,
      hostId,
      deviceId: deviceIdentity.id,
      ephPubC,
      nonceC,
      ts,
      sigC,
    },
    state: {
      ephPrivateKey: eph.privateKey,
      ephPubC,
      nonceC,
    },
  };
}

/** Step 2 of PFS E2EE handshake: host verifies trusted device and returns signed ServerHello + keys. */
export async function acceptClientHello({
  hostIdentity,
  deviceKey,
  clientHello,
  maxClockSkewMs = 5 * 60_000,
}: {
  hostIdentity: Identity;
  deviceKey: { deviceId: string; signPublic: string };
  clientHello: ClientHello;
  maxClockSkewMs?: number;
}): Promise<Session & { serverHello: ServerHello }> {
  if (
    clientHello?.v !== 1 ||
    clientHello?.type !== 'client_hello' ||
    clientHello.hostId !== hostIdentity.id ||
    clientHello.deviceId !== deviceKey.deviceId
  ) {
    throw new Error('invalid_client_hello');
  }
  if (
    typeof clientHello.ts !== 'number' ||
    Math.abs(Date.now() - clientHello.ts) > maxClockSkewMs
  ) {
    throw new Error('handshake_clock_skew');
  }
  const canonicalC = `hello-c-v1|${hostIdentity.id}|${deviceKey.deviceId}|${clientHello.ephPubC}|${clientHello.nonceC}|${clientHello.ts}`;
  const validC = await verify(deviceKey.signPublic, clientHello.sigC, canonicalC);
  if (!validC) throw new Error('invalid_client_signature');

  const ephS = await ephemeralKeyPair();
  const ephPubS = ephS.publicKey;
  const nonceS = toBase64Url(randomBytes(16));
  const sessionId = toBase64Url(randomBytes(16));
  const canonicalS = `hello-s-v1|${hostIdentity.id}|${deviceKey.deviceId}|${sessionId}|${clientHello.ephPubC}|${ephPubS}|${clientHello.nonceC}|${nonceS}`;
  const sigS = await sign(hostIdentity, canonicalS);

  const keys = await deriveSessionKeys({
    myEphPrivateKey: ephS.privateKey,
    peerEphPublicBase64Url: clientHello.ephPubC,
    nonceC: clientHello.nonceC,
    nonceS,
    hostId: hostIdentity.id,
    deviceId: deviceKey.deviceId,
    sessionId,
  });

  return {
    sessionId,
    keys,
    serverHello: {
      v: 1 as const,
      type: 'server_hello' as const,
      hostId: hostIdentity.id,
      deviceId: deviceKey.deviceId,
      sessionId,
      ephPubS,
      nonceS,
      sigS,
    },
  };
}

/** Step 3 of PFS E2EE handshake: client verifies pinned host signature and derives matching session keys. */
export async function finishClientHandshake({
  hostId,
  hostSignPublic,
  deviceIdentity,
  clientState,
  serverHello,
}: {
  hostId: string;
  hostSignPublic: string;
  deviceIdentity: DeviceIdentity;
  clientState: Awaited<ReturnType<typeof createClientHello>>['state'];
  serverHello: ServerHello;
}): Promise<Session> {
  if (
    serverHello?.v !== 1 ||
    serverHello?.type !== 'server_hello' ||
    serverHello.hostId !== hostId ||
    serverHello.deviceId !== deviceIdentity.id ||
    typeof serverHello.sessionId !== 'string'
  ) {
    throw new Error('invalid_server_hello');
  }
  const canonicalS = `hello-s-v1|${hostId}|${deviceIdentity.id}|${serverHello.sessionId}|${clientState.ephPubC}|${serverHello.ephPubS}|${clientState.nonceC}|${serverHello.nonceS}`;
  const validS = await verify(hostSignPublic, serverHello.sigS, canonicalS);
  if (!validS) throw new Error('invalid_host_signature');

  const keys = await deriveSessionKeys({
    myEphPrivateKey: clientState.ephPrivateKey,
    peerEphPublicBase64Url: serverHello.ephPubS,
    nonceC: clientState.nonceC,
    nonceS: serverHello.nonceS,
    hostId,
    deviceId: deviceIdentity.id,
    sessionId: serverHello.sessionId,
  });
  return { sessionId: serverHello.sessionId, keys };
}

function makeNonce(direction: Header['direction'], seq: number) {
  if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error('invalid_sequence');
  const iv = new Uint8Array(12);
  iv[0] = direction === 'c2s' ? 1 : 2;
  const view = new DataView(iv.buffer);
  view.setUint32(4, Math.floor(seq / 2 ** 32));
  view.setUint32(8, seq);
  return iv;
}

// HHF1 uses cumulative plaintext offsets. Domain 4 is separate from the two JSON
// directions and domain 3 (file downloads). Only one sender owns a stream's offsets.
export const screenChunkBytes = 16_384 - 28;
function screenParameters(session: Session, offset: number) {
  const iv = makeNonce('c2s', offset + 1);
  iv[0] = 4;
  const aad = encode(`hh-e2ee-v1|screen|${session.sessionId}|c2s|${offset}`);
  return { iv, aad, key: session.keys.c2sKey };
}

export async function sealScreenChunk(
  session: Session,
  offset: number,
  bytes: Uint8Array<ArrayBuffer>,
) {
  if (!bytes.length || bytes.length > screenChunkBytes) throw new Error('invalid_screen_chunk');
  const { key, iv, aad } = screenParameters(session, offset);
  let ciphertext: Uint8Array;
  if (typeof key === 'string') {
    const provider = rawProvider();
    ciphertext =
      typeof provider.aesGcmEncryptBytes === 'function'
        ? await provider.aesGcmEncryptBytes(key, toBase64Url(iv), bytes, toBase64Url(aad))
        : fromBase64Url(await encrypt(key, iv, aad, bytes));
  } else {
    ciphertext = new Uint8Array(
      await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, bytes),
    );
  }
  if (ciphertext.length !== bytes.length + 16) throw new Error('invalid_screen_tag');
  const frame = new Uint8Array(12 + ciphertext.length);
  frame.set(encode('HHF1'));
  const view = new DataView(frame.buffer);
  view.setUint32(4, Math.floor(offset / 2 ** 32));
  view.setUint32(8, offset);
  frame.set(ciphertext, 12);
  return frame;
}

export async function openScreenChunk(session: Session, frame: Uint8Array) {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (
    frame.length <= 28 ||
    frame.length > screenChunkBytes + 28 ||
    view.getUint32(0) !== 0x48484631
  )
    throw new Error('invalid_screen_chunk');
  const offset = view.getUint32(4) * 2 ** 32 + view.getUint32(8);
  const { key, iv, aad } = screenParameters(session, offset);
  const ciphertext = frame.subarray(12);
  const bytes =
    typeof key === 'string'
      ? await decrypt(key, iv, aad, toBase64Url(ciphertext))
      : await subtle().decrypt(
          { name: 'AES-GCM', iv, additionalData: aad },
          key,
          new Uint8Array(ciphertext),
        );
  return { offset, bytes: new Uint8Array(bytes) };
}

function makeAad({ v, type, sessionId, hostId, deviceId, direction, seq }: Header) {
  return encode(`hh-e2ee-v${v}|${type}|${sessionId}|${hostId}|${deviceId}|${direction}|${seq}`);
}

/** Sliding-window anti-replay tracker (supports strict monotonic or bounded out-of-order RPC). */
export class ReplayWindow {
  private windowSize: number;
  private maxSeq: number;
  private seen: Set<number>;
  constructor(windowSize = 64) {
    this.windowSize = windowSize;
    this.maxSeq = 0;
    this.seen = new Set();
  }

  accept(seq: number) {
    if (!Number.isSafeInteger(seq) || seq <= 0) return false;
    if (this.windowSize <= 1) {
      if (seq <= this.maxSeq) return false;
      this.maxSeq = seq;
      return true;
    }
    if (seq > this.maxSeq) {
      const floor = seq - this.windowSize;
      for (const old of this.seen) {
        if (old <= floor) this.seen.delete(old);
      }
      this.maxSeq = seq;
      this.seen.add(seq);
      return true;
    }
    if (seq <= this.maxSeq - this.windowSize || this.seen.has(seq)) return false;
    this.seen.add(seq);
    return true;
  }
}

export async function sealEnvelope({
  key,
  type,
  sessionId,
  hostId,
  deviceId,
  direction,
  seq,
  payload,
}: Omit<Header, 'v'> & { key: Key; payload: unknown }) {
  const header = { v: 1 as const, type, sessionId, hostId, deviceId, direction, seq };
  const iv = makeNonce(direction, seq);
  const aad = makeAad(header);
  const ciphertext = await encrypt(key, iv, aad, encode(JSON.stringify(payload)));
  return { ...header, ciphertext };
}

export async function openEnvelope({
  key,
  envelope,
  expectedType,
  expectedSessionId,
  expectedHostId,
  expectedDeviceId,
  expectedDirection,
  replayWindow,
}: {
  key: Key;
  envelope: Envelope;
  expectedType: Header['type'];
  expectedSessionId: string;
  expectedHostId: string;
  expectedDeviceId: string;
  expectedDirection: Header['direction'];
  replayWindow: ReplayWindow;
}) {
  if (
    envelope?.v !== 1 ||
    envelope.type !== expectedType ||
    envelope.sessionId !== expectedSessionId ||
    envelope.hostId !== expectedHostId ||
    envelope.deviceId !== expectedDeviceId ||
    envelope.direction !== expectedDirection
  ) {
    throw new Error('envelope_header_mismatch');
  }
  const iv = makeNonce(envelope.direction, envelope.seq);
  const aad = makeAad(envelope);
  const plain = await decrypt(key, iv, aad, envelope.ciphertext);
  // Only authenticated frames can advance the receive window.
  if (!replayWindow.accept(envelope.seq)) throw new Error('replay_detected');
  return JSON.parse(decode(plain)) as unknown;
}
