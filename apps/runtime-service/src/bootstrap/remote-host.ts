import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  ApplicationError,
  type AccountRequestContext,
  type RequestContext,
} from '@hi-harness/contracts';
import { readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';
import { startHubLoopbackGateway, type GatewayDependencies } from '@hi-harness/gateway';
import type { RemotePairingTarget } from '@hi-harness/plugin-sdk';
import type { AccountAuthentication } from '@hi-harness/identity';
import {
  createSecureHost,
  generateIdentity,
  type Identity,
  type TrustedDevice,
} from '@hi-harness/secure-transport';
import { bridge } from './remote-bridge.js';

interface Binding {
  tenantId: string;
  accountId: string;
  grantId: string;
  token: string;
  device: TrustedDevice;
}

export interface RemoteHostOptions {
  accounts: AccountAuthentication;
  checkDeviceSession(
    token: string,
  ): Promise<{ account: AccountRequestContext; device: { deviceId: string } | null }>;
  createDirectGatewayDependencies(): GatewayDependencies;
  syncIntervalMs?: number;
}

// Legacy mobile clients used fixed names. This hint is display-only and never grants access.
function displayPlatform(device: TrustedDevice) {
  return (
    device.platform ??
    (device.deviceName === 'iPhone'
      ? 'ios'
      : device.deviceName === 'Android Device'
        ? 'android'
        : 'web')
  );
}
function sameOwner(binding: Binding, owner: AccountRequestContext) {
  return (
    binding.tenantId === owner.scope.tenantId &&
    binding.accountId === owner.scope.accountId &&
    owner.principalId === binding.accountId
  );
}
function denied(): never {
  throw Object.assign(
    new ApplicationError('unauthenticated', 'Active device authorization required'),
    { status: 401 },
  );
}

// The whole record is authenticated, including both public keys, the grant, owner and session.
// Never load transport-only trusted-devices.json as an authorization source.
async function bindingStore(directory: string) {
  const identityFile = join(directory, 'host.json');
  const bindingsFile = join(directory, 'bindings.json');
  const saved = await readOptionalTextFile(identityFile);
  const raw = await readOptionalTextFile(bindingsFile);
  if (!saved && raw) throw new Error('Remote host key missing');
  const material: { identity: Identity; key: string } = saved
    ? JSON.parse(saved)
    : {
        identity: await generateIdentity(),
        key: randomBytes(32).toString('base64url'),
      };
  if (!saved) await writePrivateTextFile(identityFile, JSON.stringify(material));
  const key = Buffer.from(material.key, 'base64url');
  const aad = Buffer.from(
    JSON.stringify(['remote-v1', material.identity.signPublic, material.identity.dhPublic]),
  );
  function read(): Binding[] {
    if (!raw) return [];
    const { iv, tag, data } = JSON.parse(raw);
    const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    cipher.setAAD(aad);
    cipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return JSON.parse(
      Buffer.concat([cipher.update(Buffer.from(data, 'base64url')), cipher.final()]).toString(),
    );
  }
  return {
    identity: material.identity,
    read,
    async save(bindings: Map<string, Binding>) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aad);
      const data = Buffer.concat([
        cipher.update(JSON.stringify([...bindings.values()])),
        cipher.final(),
      ]);
      await writePrivateTextFile(
        bindingsFile,
        JSON.stringify({
          iv: iv.toString('base64url'),
          tag: cipher.getAuthTag().toString('base64url'),
          data: data.toString('base64url'),
        }),
      );
    },
  };
}

export async function createRemoteHost(
  directory: string,
  options: RemoteHostOptions,
  scope?: RequestContext,
) {
  const { accounts } = options;
  const store = await bindingStore(directory);
  const bindings = new Map<string, Binding>();
  const byToken = new Map<string, string>();
  function bind(binding: Binding) {
    bindings.set(binding.device.deviceId, binding);
    byToken.set(binding.token, binding.device.deviceId);
  }
  function remove(binding: Binding) {
    bindings.delete(binding.device.deviceId);
    byToken.delete(binding.token);
  }
  const deps = options.createDirectGatewayDependencies();
  const pending = new Map<
    string,
    { group: string; ticket: string; owner: RequestContext; expires: number }
  >();
  const groupOf = (owner: AccountRequestContext) =>
    JSON.stringify([owner.scope.tenantId, owner.scope.accountId]);
  function clear(owner: AccountRequestContext) {
    const group = groupOf(owner);
    for (const [code, item] of pending)
      if (item.group === group || item.expires <= Date.now()) pending.delete(code);
    return host.clearPairInvites(group);
  }
  let stopped = false;
  let writes = Promise.resolve();
  function serialize<T>(operation: () => Promise<T>) {
    const result = writes.then(operation);
    writes = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  async function verify(binding: Binding) {
    const { context, device } = await accounts.authenticateSession(binding.token);
    if (
      stopped ||
      !sameOwner(binding, context) ||
      (scope && !sameOwner(binding, scope)) ||
      device?.deviceId !== binding.grantId ||
      device.grantSource !== 'pairing'
    )
      denied();
  }
  async function activeBinding(binding: Binding) {
    try {
      await verify(binding);
      return true;
    } catch (error) {
      if (error instanceof ApplicationError && error.code === 'unauthenticated' && !stopped)
        return false;
      throw error;
    }
  }
  const records = store.read();
  for (const binding of records) {
    if (!(await activeBinding(binding))) continue;
    bind(binding);
  }
  if (records.length !== bindings.size) await store.save(bindings);
  function lookup(device: TrustedDevice) {
    const binding = bindings.get(device.deviceId);
    if (
      !binding ||
      device.signPublic !== binding.device.signPublic ||
      device.dhPublic !== binding.device.dhPublic
    )
      denied();
    return binding;
  }
  function fromToken(token: string) {
    const binding = bindings.get(byToken.get(token) ?? '');
    if (stopped || !binding || binding.token !== token) denied();
    return binding;
  }
  const gateway = await startHubLoopbackGateway(
    {
      ...deps,
      async authenticate(token, agentId) {
        const binding = fromToken(token);
        const owner = await deps.authenticate(token, agentId);
        if (!sameOwner(binding, owner)) denied();
        return owner;
      },
      accounts: {
        ...deps.accounts!,
        async logout(token) {
          const binding = fromToken(token);
          await verify(binding);
          await accounts.logout(token);
        },
      },
      async updateDeviceProfile(token, body) {
        const binding = fromToken(token);
        return host.updateProfile(binding.device.deviceId, body);
      },
    },
    options.syncIntervalMs,
  );
  const host = await createSecureHost({
    hostIdentity: store.identity,
    ...bridge(gateway.url, (id) => bindings.get(id)?.token ?? denied()),
    authority: {
      devices: [...bindings.values()].map((record) => record.device),
      async authorize(device) {
        const binding = lookup(device);
        const session = await options.checkDeviceSession(binding.token).catch((error) => {
          if (error instanceof ApplicationError && error.code === 'unauthenticated') denied();
          throw Object.assign(new Error('device_session_unavailable'), { status: 503 });
        });
        if (
          stopped ||
          session.device?.deviceId !== binding.grantId ||
          !sameOwner(binding, session.account) ||
          bindings.get(device.deviceId)?.token !== binding.token
        )
          denied();
      },
      pair(code, device) {
        return serialize(async () => {
          const invite = pending.get(code);
          pending.delete(code);
          if (stopped || !invite) denied();
          const { owner, ticket } = invite;
          const previous = bindings.get(device.deviceId);
          if (previous && (!sameOwner(previous, owner) || (await activeBinding(previous))))
            denied();
          const result = await accounts.exchangePairing({
            pairingCode: ticket,
            device: { deviceName: device.deviceName, platform: displayPlatform(device) },
            clientKey: store.identity.id,
          });
          const binding: Binding = {
            tenantId: owner.scope.tenantId,
            accountId: owner.scope.accountId,
            device,
            grantId: result.device.deviceId,
            token: result.token,
          };
          try {
            await verify(binding);
            await deps.authenticate(binding.token);
            if (previous) {
              // Logout or expiry invalidates a session without removing its device grant.
              // Retire it only after a new single-use pairing, before publishing replacement keys.
              await accounts.revokeDevice(owner, previous.grantId);
              remove(previous);
              await host.revokeDevice(device.deviceId);
            }
            const next = new Map(bindings).set(device.deviceId, binding);
            await store.save(next);
            if (stopped) denied();
            bind(binding);
          } catch (error) {
            await accounts.revokeDevice(owner, binding.grantId);
            throw error;
          }
        });
      },
      update(device) {
        return serialize(async () => {
          const binding = lookup(device);
          await verify(binding);
          const updated = { ...binding, device: { ...binding.device, ...device } };
          await store.save(new Map(bindings).set(device.deviceId, updated));
          bindings.set(device.deviceId, updated);
        });
      },
    },
  }).catch(async (error) => {
    await gateway.close();
    throw error;
  });
  async function forget(owner: AccountRequestContext, grantId: string) {
    return serialize(async () => {
      const entry = [...bindings.values()].find(
        (item) => item.grantId === grantId && sameOwner(item, owner),
      );
      if (!entry) return;
      remove(entry);
      await host.revokeDevice(entry.device.deviceId);
      await store.save(bindings);
    });
  }
  return {
    host,
    forget,
    invite(owner: RequestContext, input: RemotePairingTarget) {
      return serialize(async () => {
        if (stopped) denied();
        const issued = await accounts.createPairing(owner);
        clear(owner);
        const group = groupOf(owner);
        const invite = host.createPairInvite(input, group);
        pending.set(invite.pairCode, {
          group,
          ticket: issued.pairingCode,
          owner,
          expires: Date.parse(issued.expiresAt),
        });
        return { ...invite, expiresAt: issued.expiresAt };
      });
    },
    clear(owner: AccountRequestContext) {
      return serialize(async () => clear(owner));
    },
    list(owner: RequestContext) {
      return host.listDevices().flatMap((item) => {
        const binding = bindings.get(item.deviceId);
        return binding && sameOwner(binding, owner) ? [{ ...item, deviceId: binding.grantId }] : [];
      });
    },
    async rename(owner: RequestContext, grantId: string, alias: string) {
      const binding = [...bindings.values()].find(
        (item) => item.grantId === grantId && sameOwner(item, owner),
      );
      if (!binding) return false;
      const result = await host.renameDevice(binding.device.deviceId, alias);
      return result && { ...result, deviceId: binding.grantId };
    },
    async revoke(owner: RequestContext, id: string) {
      const binding = bindings.get(id);
      if (!binding || !sameOwner(binding, owner)) return false;
      const revoked = await accounts.revokeDevice(owner, binding.grantId);
      await forget(owner, binding.grantId);
      return revoked;
    },
    async close() {
      stopped = true;
      pending.clear();
      host.closeAll();
      await writes;
      await gateway.close();
    },
  };
}
export type RemoteHost = Awaited<ReturnType<typeof createRemoteHost>>;
