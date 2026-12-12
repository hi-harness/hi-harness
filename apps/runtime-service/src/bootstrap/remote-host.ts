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
import type { AccountAuthentication, AuthenticatedSession } from '@hi-harness/identity';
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
  sessionId: string;
  device: TrustedDevice;
}

export interface RemoteHostOptions {
  accounts: AccountAuthentication;
  checkDeviceSession(
    session: AuthenticatedSession,
  ): Promise<{ account: AccountRequestContext; device: { deviceId: string } | null }>;
  createDirectGatewayDependencies(
    verifiedKeySession: (handle: string) => Promise<AuthenticatedSession>,
  ): GatewayDependencies;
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

export async function createRemoteHost(directory: string, options: RemoteHostOptions) {
  const { accounts } = options;
  const store = await bindingStore(directory);
  const bindings = new Map<string, Binding>();
  // Private Gateway handles are random, local to this host and never written to disk.
  const handles = new Map<string, string>();
  const byHandle = new Map<string, string>();
  function bind(binding: Binding) {
    const handle = randomBytes(32).toString('base64url');
    const id = binding.device.deviceId;
    bindings.set(id, binding);
    handles.set(id, handle);
    byHandle.set(handle, id);
  }
  function remove(binding: Binding) {
    const id = binding.device.deviceId;
    bindings.delete(id);
    byHandle.delete(handles.get(id)!);
    handles.delete(id);
  }
  function keyOf(device: TrustedDevice) {
    return { hostId: store.identity.id, signPublic: device.signPublic, dhPublic: device.dhPublic };
  }
  function sessionOf(binding: Binding) {
    return { ...keyOf(binding.device), sessionId: binding.sessionId };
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
    if (!binding.sessionId) denied();
    const session = await accounts.authenticateDeviceKey(sessionOf(binding));
    const { context, device } = session;
    if (
      stopped ||
      !sameOwner(binding, context) ||
      device?.deviceId !== binding.grantId ||
      device.grantSource !== 'pairing'
    )
      denied();
    return session;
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
  function fromHandle(handle: string) {
    const binding = bindings.get(byHandle.get(handle) ?? '');
    if (stopped || !binding) denied();
    return binding;
  }
  const deps = options.createDirectGatewayDependencies((handle) => verify(fromHandle(handle)));
  const gateway = await startHubLoopbackGateway(
    {
      ...deps,
      accounts: {
        ...deps.accounts!,
        async logout(token) {
          const binding = fromHandle(token);
          await verify(binding);
          await accounts.logoutDeviceKey(sessionOf(binding));
        },
      },
      async updateDeviceProfile(token, body) {
        const binding = fromHandle(token);
        return host.updateProfile(binding.device.deviceId, body);
      },
    },
    options.syncIntervalMs,
  );
  const host = await createSecureHost({
    hostIdentity: store.identity,
    ...bridge(gateway.url, (id) => handles.get(id) ?? denied()),
    authority: {
      getDevice(id, scope) {
        const binding = bindings.get(id);
        return binding &&
          (!scope || (binding.tenantId === scope.tenantId && binding.accountId === scope.accountId))
          ? binding.device
          : undefined;
      },
      devices: () => [...bindings.values()].map((record) => record.device),
      async authorize(device) {
        const binding = lookup(device);
        const session = await verify(binding)
          .then(options.checkDeviceSession)
          .catch((error) => {
            if (error instanceof ApplicationError && error.code === 'unauthenticated') denied();
            throw Object.assign(new Error('device_session_unavailable'), { status: 503 });
          });
        if (
          stopped ||
          session.device?.deviceId !== binding.grantId ||
          !sameOwner(binding, session.account) ||
          bindings.get(device.deviceId)?.sessionId !== binding.sessionId
        )
          denied();
      },
      pair(code, device, clientIp, scope) {
        return serialize(async () => {
          if (stopped) denied();
          const previous = bindings.get(device.deviceId);
          if (previous && (await activeBinding(previous))) return false;
          const result = await accounts
            .exchangeKeyPairing({
              pairingCode: code,
              device: { deviceName: device.deviceName, platform: displayPlatform(device) },
              key: keyOf(device),
              clientKey: clientIp,
              ...(scope ? { scope } : {}),
            })
            .catch((error) => {
              if (error instanceof ApplicationError && error.code === 'pairing_invalid')
                return null;
              throw error;
            });
          if (!result) return false;
          const { owner } = result;
          const binding: Binding = {
            tenantId: owner.scope.tenantId,
            accountId: owner.scope.accountId,
            device,
            grantId: result.device.deviceId,
            sessionId: result.sessionId,
          };
          try {
            if (previous && !sameOwner(previous, owner)) denied();
            await verify(binding).then(options.checkDeviceSession);
            if (previous) {
              // Logout or expiry invalidates a session without removing its device grant.
              // Retire it only after a new single-use pairing, before publishing replacement keys.
              await accounts.revokeDevice(owner, previous.grantId);
              remove(previous);
              host.disconnectDevice(device.deviceId);
            }
            const next = new Map(bindings).set(device.deviceId, binding);
            await store.save(next);
            if (stopped) denied();
            bind(binding);
            return true;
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
      host.disconnectDevice(entry.device.deviceId);
      await store.save(bindings);
    });
  }
  return {
    host,
    forget,
    invite(owner: RequestContext, input: RemotePairingTarget) {
      return serialize(async () => {
        if (stopped) denied();
        const issued = await accounts.createPairing(owner, host.hostId);
        return host.createPairInvite(input, issued);
      });
    },
    clear(owner: AccountRequestContext) {
      return serialize(() => accounts.clearPairing(owner));
    },
    list(owner: RequestContext, useKeyId = false) {
      return host.listDevices().flatMap((item) => {
        const binding = bindings.get(item.deviceId);
        return binding && sameOwner(binding, owner)
          ? [{ ...item, deviceId: useKeyId ? item.deviceId : binding.grantId }]
          : [];
      });
    },
    async rename(owner: RequestContext, id: string, alias: string, useKeyId = false) {
      const binding = [...bindings.values()].find(
        (item) => (useKeyId ? item.device.deviceId : item.grantId) === id && sameOwner(item, owner),
      );
      if (!binding) return false;
      const result = await host.renameDevice(binding.device.deviceId, alias);
      return result && { ...result, deviceId: id };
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
      byHandle.clear();
      handles.clear();
      host.closeAll();
      await writes;
      await gateway.close();
    },
  };
}
export type RemoteHost = Awaited<ReturnType<typeof createRemoteHost>>;
