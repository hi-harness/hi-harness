import { checkServerIdentity } from 'node:tls';
import { createHash, X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import WebSocket from 'ws';
import { createHubRelayChannel } from '../../packages/secure-transport/dist/index.js';
import assert from 'node:assert/strict';
// Use real TLS in place of the mobile OS adapter. Check both the test CA and the QR pin.
export function directChannel(directUrl, hostId, deviceId, pin) {
  assert.ok(pin);
  const tls = {
    agent: false,
    checkServerIdentity(host, peer) {
      const error = checkServerIdentity(host, peer);
      if (error) return error;
      const key = new X509Certificate(peer.raw).publicKey.export({ type: 'spki', format: 'der' });
      if (createHash('sha256').update(key).digest('base64url') !== pin)
        return new Error('SPKI mismatch');
    },
  };
  return createHubRelayChannel({
    directUrl,
    hostId,
    deviceId,
    fetchImpl(url, init) {
      return new Promise((resolve, reject) => {
        const req = httpsRequest(
          url,
          { ...tls, method: init.method, headers: init.headers, signal: init.signal ?? undefined },
          async (res) => {
            const chunks = [];
            for await (const data of res) chunks.push(data);
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode }));
          },
        );
        req.on('error', reject);
        req.end(init.body);
      });
    },
    WebSocketImpl: class extends WebSocket {
      constructor(url) {
        super(url, tls);
      }
    },
  });
}
