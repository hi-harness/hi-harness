// Standalone v1 peer using Node's classic crypto API, independent of the browser implementation.
import { createServer } from 'node:http';
import {
  generateKeyPairSync,
  createPublicKey,
  randomBytes,
  sign,
  verify,
  createHash,
  hkdfSync,
  diffieHellman,
  createCipheriv,
  createDecipheriv,
} from 'node:crypto';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { Server: WebSocketServer } = createRequire(import.meta.url)('ws');

const b64 = (b) => b.toString('base64url');
const bytes = (s) => Buffer.from(s, 'base64url');
const pub = (pair) => pair.publicKey.export({ format: 'jwk' }).x;
const key = (crv, x) => createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv, x } });
const id = (x) => createHash('sha256').update(bytes(x)).digest('hex').slice(0, 24);
const nonce = () => b64(randomBytes(16));
function derive(pair, x, salt, info) {
  const secret = diffieHellman({ privateKey: pair.privateKey, publicKey: key('X25519', x) });
  return hkdfSync('sha256', secret, salt, info, 32);
}
function crypt(key, iv, aad, body) {
  const cipher =
    typeof body === 'string'
      ? createDecipheriv('aes-256-gcm', key, iv)
      : createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  if (typeof body === 'string') {
    const input = bytes(body);
    cipher.setAuthTag(input.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(input.subarray(0, -16)), cipher.final()]));
  }
  return b64(
    Buffer.concat([cipher.update(JSON.stringify(body)), cipher.final(), cipher.getAuthTag()]),
  );
}
export async function relay(t, { onPing, onRequest } = {}) {
  const signer = generateKeyPairSync('ed25519'),
    dh = generateKeyPairSync('x25519');
  const hostId = id(pub(signer)),
    pairCode = b64(randomBytes(24)),
    wire = [];
  const signature = (text) => b64(sign(null, Buffer.from(text), signer.privateKey));
  let device, session, previous;
  function handle(packet, stream) {
    wire.push(JSON.stringify(packet));
    const { targetHostId, deviceId, envelope: f } = packet;
    assert.equal(targetHostId, hostId);
    assert.equal(f.hostId, hostId);
    assert.equal(f.v, 1);
    if (f.type === 'pair_req') {
      const info = hostId + '|' + f.ephPub;
      const req = crypt(
        derive(dh, f.ephPub, 'hh-pair-req-v1', info),
        bytes(f.iv),
        'hh-pair-req|' + info,
        f.ciphertext,
      );
      assert.equal(req.pairCode, pairCode);
      assert.equal(id(req.deviceSignPublic), deviceId);
      device = key('Ed25519', req.deviceSignPublic);
      assert.ok(
        verify(
          null,
          Buffer.from(
            [
              'pair-v1',
              hostId,
              pairCode,
              deviceId,
              req.deviceSignPublic,
              req.deviceDhPublic,
              req.deviceName,
            ].join('|'),
          ),
          device,
          bytes(req.sig),
        ),
      );
      const iv = randomBytes(12);
      return {
        v: 1,
        type: 'pair_ack',
        hostId,
        iv: b64(iv),
        ciphertext: crypt(derive(dh, f.ephPub, 'hh-pair-ack-v1', info), iv, 'hh-pair-ack|' + info, {
          hostId,
          deviceId,
          ok: true,
          error: null,
          sig: signature(['pair-ack-v1', hostId, deviceId, 1, ''].join('|')),
        }),
      };
    }
    assert.equal(f.deviceId, deviceId);
    if (f.type === 'client_hello') {
      assert.ok(
        verify(
          null,
          Buffer.from(['hello-c-v1', hostId, deviceId, f.ephPubC, f.nonceC, f.ts].join('|')),
          device,
          bytes(f.sigC),
        ),
      );
      const eph = generateKeyPairSync('x25519'),
        ephPubS = pub(eph),
        nonceS = nonce(),
        sessionId = nonce();
      const deriveKey = (dir) =>
        derive(
          eph,
          f.ephPubC,
          f.nonceC + '|' + nonceS,
          ['hh-e2ee-v1', hostId, deviceId, sessionId, dir].join('|'),
        );
      const keys = { sessionId, c2s: deriveKey('c2s'), s2c: deriveKey('s2c') };
      if (stream) stream.keys = keys;
      else session = keys;
      return {
        v: 1,
        type: 'server_hello',
        hostId,
        deviceId,
        ephPubS,
        nonceS,
        sessionId,
        sigS: signature(
          ['hello-s-v1', hostId, deviceId, sessionId, f.ephPubC, ephPubS, f.nonceC, nonceS].join(
            '|',
          ),
        ),
      };
    }
    const keys = stream?.keys ?? session;
    assert.equal(f.sessionId, keys.sessionId);
    assert.equal(f.type, stream ? 'sync_frame' : 'rpc_req');
    assert.equal(f.direction, 'c2s');
    const transform = (type, direction, payload) => {
      const iv = Buffer.alloc(12);
      iv[0] = direction === 'c2s' ? 1 : 2;
      iv.writeBigUInt64BE(BigInt(f.seq), 4);
      return crypt(
        keys[direction],
        iv,
        ['hh-e2ee-v1', type, f.sessionId, hostId, deviceId, direction, f.seq].join('|'),
        payload,
      );
    };
    const req = transform(f.type, 'c2s', f.ciphertext);
    if (stream && req.type === 'ping') {
      onPing();
      return null;
    }
    if (stream) assert.equal(req.type, 'auth');
    if (req.path === '/replay') return previous;
    const type = stream ? 'sync_frame' : 'rpc_res';
    const payload = stream
      ? { type: 'ready', agentId: req.agentId }
      : { ok: true, requestSeq: f.seq, status: 200, body: onRequest ? onRequest(req) : req };
    const res = { ...f, type, direction: 's2c', ciphertext: transform(type, 's2c', payload) };
    if (!stream) previous = res;
    return res;
  }
  const server = createServer(async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/relay/rpc');
    let input = '';
    for await (const part of req) input += part;
    res.end(JSON.stringify({ envelope: handle(JSON.parse(input)) }));
  });
  const wss = new WebSocketServer({ server, path: '/v1/relay/stream' });
  wss.on('connection', (socket, req) => {
    const params = new URL(req.url, 'http://localhost').searchParams;
    assert.equal(params.get('role'), 'client');
    assert.equal(params.get('hostId'), hostId);
    socket.on('message', (data) => {
      const envelope = handle(JSON.parse(data), socket);
      if (!envelope) return;
      socket.send(JSON.stringify({ envelope }));
      if (!onPing && envelope.type === 'sync_frame') socket.close();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    server.close();
  });
  const invite = {
    v: 1,
    transport: 'hub',
    expiresAt: new Date(Date.now() + 180000).toISOString(),
    hostId,
    hostName: 'Studio',
    hostSignPublic: pub(signer),
    hostDhPublic: pub(dh),
    pairCode,
    relayUrl: 'http://127.0.0.1:' + server.address().port,
  };
  return { wire, invite };
}
