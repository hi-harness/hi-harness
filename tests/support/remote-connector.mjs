import { checkServerIdentity } from 'node:tls';
import { createHash, X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import WebSocket from 'ws';
import { createHubRelayChannel } from '../../packages/secure-transport/dist/index.js';
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export async function connectorPackage(direct) {
  const source = resolve('hub', direct ? 'direct-plugin' : 'plugin');
  const pkg = JSON.parse(await readFile(join(source, 'package.json')));
  async function installPluginPackage(spec, target) {
    assert.equal(spec, pkg.name);
    const root = join(target, 'node_modules', pkg.name);
    await mkdir(root, { recursive: true });
    for (const file of ['package.json', ...pkg.files])
      await cp(join(source, file), join(root, file), { recursive: true });
    // Both standalone connectors pin the same packages as Desktop. Use the frozen
    // workspace install so a clean checkout needs no per-connector npm install.
    const desktopPackages = resolve('apps/desktop/node_modules');
    await mkdir(join(root, 'node_modules'));
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      const dependency = join(desktopPackages, name);
      assert.equal(JSON.parse(await readFile(join(dependency, 'package.json'))).version, version);
      await symlink(dependency, join(root, 'node_modules', name), 'junction');
    }
  }
  return { pkg, installPluginPackage };
}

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
