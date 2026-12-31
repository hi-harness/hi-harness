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
    },
  });
  return {
    ...host,
    registered: (id) => devices.get(id),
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

// Only the ICE layer is simulated. Signaling, grants, RPC and sync use the real Hub and transport.
export function createTestPeerPair(protocol) {
  const ends = [];
  let label;
  async function createHubPeer(iceServers) {
    const index = ends.length;
    const dc = {
      readyState: 'connecting',
      bufferedAmount: 0,
      send(data) {
        const other = ends[1 - index].dc;
        queueMicrotask(() => other.onmessage?.({ data }));
      },
    };
    const peer = {
      iceServers,
      dc,
      iceGatheringState: 'complete',
      createDataChannel(name) {
        label = dc.label = name;
        return dc;
      },
      createOffer() {
        return { type: 'offer', sdp: 'm=application test-offer' };
      },
      createAnswer() {
        return { type: 'answer', sdp: 'm=application test-answer' };
      },
      setLocalDescription(desc) {
        this.localDescription = desc;
      },
      async setRemoteDescription({ type }) {
        if (type === 'offer') return;
        const host = ends[1];
        host.dc.label = label;
        host.ondatachannel({ channel: host.dc });
        for (const { dc } of ends) {
          dc.readyState = 'open';
          dc.onopen();
        }
      },
      async getStats() {
        return [
          {
            type: 'candidate-pair',
            state: 'succeeded',
            nominated: true,
            localCandidateId: 'local',
          },
          { id: 'local', protocol },
        ];
      },
      close() {
        dc.readyState = 'closed';
        dc.onclose?.();
      },
    };
    ends.push(peer);
    return peer;
  }
  return { createHubPeer, ends };
}
