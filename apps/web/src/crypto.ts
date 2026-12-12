// Client primitives adapted from hi-harness secure-transport v1 (0c93c92a).
export interface PublicIdentity {
  id: string;
  signPublic: string;
  dhPublic: string;
}
export interface Identity extends PublicIdentity {
  v: 1;
  signingKey: CryptoKey;
}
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
  keys: { c2sKey: CryptoKey; s2cKey: CryptoKey };
}
function subtle() {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto requires HTTPS or localhost');
  return globalThis.crypto.subtle;
}
let utf8Encoder: TextEncoder | undefined;
let utf8Decoder: TextDecoder | undefined;
function encode(text: string) {
  return (utf8Encoder ??= new TextEncoder()).encode(text);
}
function decode(data: ArrayBuffer) {
  return (utf8Decoder ??= new TextDecoder()).decode(data);
}

export function toBase64Url(bytes: Uint8Array | ArrayBuffer) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < u8.length; i++) binary += String.fromCharCode(u8[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(str: string) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str) || str.length % 4 === 1)
    throw new Error('Expected base64url string');
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function randomBytes(length: number) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export async function sha256Hex(bytes: BufferSource) {
  const digest = await subtle().digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function computeIdentityId(signPublicBase64Url: string) {
  return (await sha256Hex(fromBase64Url(signPublicBase64Url))).slice(0, 24);
}

/** Only the signing key is needed after registration. Sessions always use fresh X25519 keys. */
export async function generateIdentity(): Promise<Identity> {
  const signPair = (await subtle().generateKey('Ed25519', false, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const dhPair = (await subtle().generateKey('X25519', false, ['deriveBits'])) as CryptoKeyPair;
  const signPublic = toBase64Url(await subtle().exportKey('raw', signPair.publicKey));
  const dhPublic = toBase64Url(await subtle().exportKey('raw', dhPair.publicKey));
  const id = await computeIdentityId(signPublic);
  return {
    v: 1 as const,
    id,
    signPublic,
    dhPublic,
    signingKey: signPair.privateKey,
  };
}

async function importSignPublic(rawBase64Url: string) {
  return subtle().importKey('raw', fromBase64Url(rawBase64Url), 'Ed25519', false, ['verify']);
}

async function importDhPublic(rawBase64Url: string) {
  return subtle().importKey('raw', fromBase64Url(rawBase64Url), 'X25519', false, []);
}

async function deriveAesKeyFromShared(
  sharedBits: ArrayBuffer,
  saltBytes: BufferSource,
  infoString: string,
) {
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
  myEphPrivateKey: CryptoKey;
  peerEphPublicBase64Url: string;
  nonceC: string;
  nonceS: string;
  hostId: string;
  deviceId: string;
  sessionId: string;
}): Promise<Session['keys']> {
  const peerKey = await importDhPublic(peerEphPublicBase64Url);
  const shared = await subtle().deriveBits(
    { name: 'X25519', public: peerKey },
    myEphPrivateKey,
    256,
  );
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
}: {
  hostId: string;
  hostDhPublic: string;
  pairCode: string;
  deviceIdentity: Identity;
  deviceName?: string;
  deviceModel?: string;
}): Promise<{ envelope: PairRequest; ephPrivateKey: CryptoKey }> {
  const eph = (await subtle().generateKey('X25519', false, ['deriveBits'])) as CryptoKeyPair;
  const ephPub = toBase64Url(await subtle().exportKey('raw', eph.publicKey));
  const signKey = deviceIdentity.signingKey;
  deviceName = cleanLabel(deviceName) || 'Unknown Device';
  deviceModel = cleanLabel(deviceModel);
  const canonical = `pair-v1|${hostId}|${pairCode}|${deviceIdentity.id}|${deviceIdentity.signPublic}|${deviceIdentity.dhPublic}|${deviceName}`;
  const sig = toBase64Url(await subtle().sign('Ed25519', signKey, encode(canonical)));

  const hostDhKey = await importDhPublic(hostDhPublic);
  const shared = await subtle().deriveBits(
    { name: 'X25519', public: hostDhKey },
    eph.privateKey,
    256,
  );
  const key = await deriveAesKeyFromShared(shared, encode('hh-pair-req-v1'), `${hostId}|${ephPub}`);
  const iv = randomBytes(12);
  const aad = encode(`hh-pair-req|${hostId}|${ephPub}`);
  const payload = encode(
    JSON.stringify({
      pairCode,
      deviceId: deviceIdentity.id,
      platform: 'web',
      deviceSignPublic: deviceIdentity.signPublic,
      deviceDhPublic: deviceIdentity.dhPublic,
      deviceName,
      ...(deviceModel ? { deviceModel } : {}),
      sig,
    }),
  );
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, payload);
  return {
    envelope: {
      v: 1 as const,
      type: 'pair_req' as const,
      hostId,
      ephPub,
      iv: toBase64Url(iv),
      ciphertext: toBase64Url(ct),
    },
    ephPrivateKey: eph.privateKey,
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
  ephPrivateKey: CryptoKey;
  ephPub: string;
  envelope: PairAck;
}) {
  if (envelope?.v !== 1 || envelope?.type !== 'pair_ack' || envelope.hostId !== hostId) {
    throw new Error('invalid_pairing_ack');
  }
  const hostDhKey = await importDhPublic(hostDhPublic);
  const shared = await subtle().deriveBits(
    { name: 'X25519', public: hostDhKey },
    ephPrivateKey,
    256,
  );
  const key = await deriveAesKeyFromShared(shared, encode('hh-pair-ack-v1'), `${hostId}|${ephPub}`);
  const aad = encode(`hh-pair-ack|${hostId}|${ephPub}`);
  const plain = await subtle().decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(envelope.iv), additionalData: aad },
    key,
    fromBase64Url(envelope.ciphertext),
  );
  const data = JSON.parse(decode(plain)) as {
    hostId: string;
    deviceId: string;
    ok: boolean;
    error: string | null;
    sig: string;
  };
  if (data.hostId !== hostId || typeof data.ok !== 'boolean')
    throw new Error('invalid_pairing_ack');
  const hostSignKey = await importSignPublic(hostSignPublic);
  const canonical = `pair-ack-v1|${hostId}|${data.deviceId}|${data.ok ? '1' : '0'}|${data.error ?? ''}`;
  const valid = await subtle().verify(
    'Ed25519',
    hostSignKey,
    fromBase64Url(data.sig),
    encode(canonical),
  );
  if (!valid) throw new Error('invalid_host_signature');
  return data;
}

/** Step 1 of PFS E2EE handshake: client creates signed ClientHello. */
export async function createClientHello({
  deviceIdentity,
  hostId,
}: {
  deviceIdentity: Identity;
  hostId: string;
}): Promise<{
  message: ClientHello;
  state: { ephPrivateKey: CryptoKey; ephPubC: string; nonceC: string };
}> {
  const eph = (await subtle().generateKey('X25519', false, ['deriveBits'])) as CryptoKeyPair;
  const ephPubC = toBase64Url(await subtle().exportKey('raw', eph.publicKey));
  const nonceC = toBase64Url(randomBytes(16));
  const ts = Date.now();
  const signKey = deviceIdentity.signingKey;
  const canonical = `hello-c-v1|${hostId}|${deviceIdentity.id}|${ephPubC}|${nonceC}|${ts}`;
  const sigC = toBase64Url(await subtle().sign('Ed25519', signKey, encode(canonical)));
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
  deviceIdentity: Identity;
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
  const hostSignKey = await importSignPublic(hostSignPublic);
  const canonicalS = `hello-s-v1|${hostId}|${deviceIdentity.id}|${serverHello.sessionId}|${clientState.ephPubC}|${serverHello.ephPubS}|${clientState.nonceC}|${serverHello.nonceS}`;
  const validS = await subtle().verify(
    'Ed25519',
    hostSignKey,
    fromBase64Url(serverHello.sigS),
    encode(canonicalS),
  );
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
  view.setBigUint64(4, BigInt(seq), false);
  return iv;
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
}: Omit<Header, 'v'> & { key: CryptoKey; payload: unknown }) {
  const header = { v: 1 as const, type, sessionId, hostId, deviceId, direction, seq };
  const iv = makeNonce(direction, seq);
  const aad = makeAad(header);
  const ct = await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    encode(JSON.stringify(payload)),
  );
  return { ...header, ciphertext: toBase64Url(ct) };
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
  key: CryptoKey;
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
  const plain = await subtle().decrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    fromBase64Url(envelope.ciphertext),
  );
  // Only authenticated frames can advance the receive window.
  if (!replayWindow.accept(envelope.seq)) throw new Error('replay_detected');
  return JSON.parse(decode(plain)) as unknown;
}
