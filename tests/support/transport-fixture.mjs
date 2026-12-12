import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createSecureHost, generateIdentity } from '../../packages/secure-transport/dist/index.js';

// Wire-level tests have no Runtime. Keep their enrollment records strictly in this fixture.
export async function createTestHost(options, dir) {
  async function read(name) {
    if (!dir) return;
    try {
      return JSON.parse(await readFile(dir + '/' + name, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  async function save(name, value) {
    if (dir) await writeFile(dir + '/' + name, JSON.stringify(value), { mode: 0o600 });
  }
  const identity = (await read('host-identity.json')) ?? (await generateIdentity());
  await save('host-identity.json', identity);
  const devices = new Map(((await read('trusted-devices.json')) ?? []).map((d) => [d.deviceId, d]));
  async function update(device) {
    devices.set(device.deviceId, device);
    await save('trusted-devices.json', [...devices.values()]);
  }
  let pending;
  const host = await createSecureHost({
    ...options,
    hostIdentity: identity,
    authority: options.authority ?? {
      getDevice: (id) => devices.get(id),
      devices: () => [...devices.values()],
      async pair(code, device) {
        if (
          !pending ||
          code !== pending.pairingCode ||
          Date.parse(pending.expiresAt) <= (options.now ?? Date.now)()
        )
          return false;
        pending = undefined;
        await update(device);
        return true;
      },
      async authorize(device) {
        if (!device || devices.get(device.deviceId) !== device) throw new Error('revoked');
      },
      update,
    },
    dispatchRpc(input) {
      if (
        !options.authority &&
        input.method === 'POST' &&
        input.path === '/v1/client/device-profile'
      )
        return host.updateProfile(input.deviceId, input.body);
      return options.dispatchRpc(input);
    },
  });
  return {
    ...host,
    createPairInvite(input, issued) {
      if (!issued && !options.authority)
        issued = {
          pairingCode: randomBytes(24).toString('base64url'),
          expiresAt: new Date((options.now ?? Date.now)() + 180000).toISOString(),
        };
      pending = issued;
      return host.createPairInvite(input, issued);
    },
    async revokeDevice(id) {
      const existed = devices.delete(id);
      host.disconnectDevice(id);
      await save('trusted-devices.json', [...devices.values()]);
      return existed;
    },
  };
}
export function transportFixture(dir, handlers = {}) {
  let peer;
  return {
    async open() {
      peer = await createTestHost(
        {
          dispatchRpc(input) {
            return handlers.request(input.method, input.path, input.body, input);
          },
          openUpstreamSync(input) {
            return handlers.openSync(input);
          },
        },
        dir,
      );
      return peer;
    },
    createPairInvite(input) {
      return peer.createPairInvite(input);
    },
  };
}
