import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { hostname } from 'node:os';
import {
  ApplicationError,
  dataScopeKey,
  type RequestContext,
  type EncryptedRoute,
  type AccountRequestContext,
} from '@hi-harness/contracts';
import type { RemoteTransport } from '@hi-harness/plugin-sdk';
import {
  connectHostToHub,
  formatHubPairingUri,
  relayOrigin,
  type HubState,
} from '@hi-harness/secure-transport';
import { createRemoteHost, type RemoteHost, type RemoteHostOptions } from './remote-host.js';
import type { HubAccessFileConfig } from '../api.js';
import type { DirectAccessManager } from './direct-access.js';
import type { GatewayDependencies } from '@hi-harness/gateway';

export type HubAccessManager = ReturnType<typeof createHubAccessManager>;
export function createHubAccessManager(
  options: RemoteHostOptions & {
    dataRoot: string;
    config?: HubAccessFileConfig;
    direct: DirectAccessManager;
    publicUrl?: string;
  },
) {
  const { config } = options;
  const root = join(options.dataRoot, 'auth', 'remote-hosts');
  let builtin: RemoteHost | undefined;
  let starting: Promise<RemoteHost> | undefined;
  let agent: ReturnType<typeof connectHostToHub> | undefined;
  let state: HubState = 'disconnected';
  const plugins = new Map<string, Promise<{ remote: RemoteHost; refs: number }>>();
  const closing = new Map<string, Promise<void>>();
  let stopped = false;

  async function encryptedRoutes() {
    const routes: EncryptedRoute[] = [];
    if (agent && config?.relayUrl) routes.push({ transport: 'hub', relayUrl: config.relayUrl });
    const direct = await options.direct.activeStatus();
    if (direct?.listening)
      for (const directUrl of direct.endpoints) {
        routes.push({
          transport: 'direct-e2ee',
          directUrl,
          ...(direct.trustMode === 'pin' && direct.tlsFingerprintSha256
            ? { tlsFingerprintSha256: direct.tlsFingerprintSha256 }
            : {}),
        });
      }
    if (options.publicUrl) routes.push({ transport: 'direct-e2ee', directUrl: options.publicUrl });
    return routes;
  }

  // One Runtime-owned endpoint for both paths. A disabled Direct listener never starts a Hub.
  async function ensureHost() {
    if (stopped) throw new ApplicationError('unavailable', 'Runtime is stopping');
    if (builtin) return builtin;
    starting ??= createRemoteHost(join(root, 'builtin'), {
      ...options,
      createDirectGatewayDependencies: (lookup) => ({
        ...options.createDirectGatewayDependencies(lookup),
        encryptedRoutes,
      }),
    })
      .then((remote) => {
        builtin = remote;
        return remote;
      })
      .finally(() => {
        starting = undefined;
      });
    return starting;
  }

  const encryptedDirect: NonNullable<GatewayDependencies['encryptedDirect']> = {
    async invite(owner, endpoint) {
      const target = await options.direct.pairingTarget(endpoint);
      const directUrl = target.endpoints[0];
      if (!directUrl) throw new ApplicationError('unavailable', 'No HTTPS endpoint available');
      const remote = await ensureHost();
      const invite = await remote.invite(owner, {
        hostName: target.hostName,
        directUrl,
        ...(target.tlsFingerprintSha256
          ? { tlsFingerprintSha256: target.tlsFingerprintSha256 }
          : {}),
      });
      return { ...target, pairingUri: formatHubPairingUri(invite), expiresAt: invite.expiresAt };
    },
    async rpc(frame, ip) {
      const { host } = await ensureHost();
      return host.handleRpcEnvelope(frame as Parameters<typeof host.handleRpcEnvelope>[0], ip);
    },
    stream(callbacks) {
      return active().host.attachSyncStream(callbacks);
    },
  };
  async function startIfEnabled() {
    if (!config?.relayUrl || config.enabled === false) return;
    const relayUrl = relayOrigin(config.relayUrl, config);
    const remote = await ensureHost();
    agent = connectHostToHub({
      relayUrl,
      secureHost: remote.host,
      ...(config.relayToken ? { relayAuthToken: config.relayToken } : {}),
      allowInsecureLoopbackHttp: config.allowInsecureLoopbackHttp === true,
      onState: (value) => {
        state = value;
      },
    });
  }
  function active() {
    if (!builtin || stopped) throw new ApplicationError('unavailable', 'Hub is inactive');
    return builtin;
  }
  const management = {
    async invite(owner: RequestContext) {
      const invite = await active().invite(owner, {
        relayUrl: config!.relayUrl!,
        hostName: hostname(),
      });
      const pairingUri = formatHubPairingUri(invite, config);
      return { invite, pairingUri, expiresAt: invite.expiresAt };
    },
    list: (owner: RequestContext) => active().list(owner),
    rename: (owner: RequestContext, id: string, alias: string) => active().rename(owner, id, alias),
  };
  function remoteTransport(
    owner: RequestContext,
    id: string,
    path: string,
    signal: AbortSignal,
  ): RemoteTransport {
    if (
      !['hub-connector', 'direct-lan-connector'].includes(id) ||
      owner.principalId !== owner.scope.accountId
    )
      throw new ApplicationError('forbidden', 'Connector owner required');
    const key = createHash('sha256')
      .update(JSON.stringify([id, dataScopeKey(owner.scope), owner.principalId]))
      .digest('hex');
    function requirePath(...paths: string[]) {
      if (stopped || signal.aborted || !paths.includes(path))
        throw new ApplicationError('forbidden', 'Inactive connector request');
    }
    async function current(expected: string) {
      requirePath(expected);
      const entry = await plugins.get(key);
      if (!entry?.refs) throw new ApplicationError('unavailable', 'Connector is inactive');
      return entry.remote;
    }
    return {
      async open() {
        requirePath('/connect', '/configure', '/tls', '/tls-generate');
        let loading = plugins.get(key);
        if (!loading) {
          loading = Promise.resolve(closing.get(key))
            .then(() => createRemoteHost(join(root, key), options, owner))
            .then((remote) => ({ remote, refs: 0 }))
            .catch((error) => {
              plugins.delete(key);
              throw error;
            });
          plugins.set(key, loading);
        }
        const entry = await loading;
        entry.refs++;
        const host = entry.remote.host;
        let closed = false;
        return {
          hostId: host.hostId,
          handleRpcEnvelope: host.handleRpcEnvelope,
          attachSyncStream: host.attachSyncStream,
          listDevices: host.listDevices,
          blockedList: host.blockedList,
          closeAll() {
            if (closed) return;
            closed = true;
            if (--entry.refs === 0 && plugins.get(key) === loading) {
              plugins.delete(key);
              const task = entry.remote.close();
              closing.set(key, task);
              void task.then(
                () => closing.delete(key),
                () => {},
              );
            }
          },
        };
      },
      async createPairInvite(input) {
        const remote = await current('/pair-invite');
        if (
          id === 'direct-lan-connector'
            ? !input.directUrl || input.relayUrl !== undefined
            : !input.relayUrl ||
              input.directUrl !== undefined ||
              input.tlsFingerprintSha256 !== undefined
        )
          throw new ApplicationError('invalid_request', 'Connector transport mismatch');
        return remote.invite(owner, input);
      },
      async clearPairInvites() {
        return (await current('/pair-clear')).clear(owner);
      },
      async renameDevice(deviceId, alias) {
        return (await current('/rename-device')).host.renameDevice(deviceId, alias);
      },
      async revokeDevice(deviceId) {
        return (await current('/revoke')).revoke(owner, deviceId);
      },
      async unblockIp(ip) {
        return (await current('/unblock')).host.unblockIp(ip);
      },
    };
  }
  async function each(operation: (remote: RemoteHost) => Promise<unknown>) {
    const tasks: Promise<unknown>[] = [];
    if (builtin) tasks.push(operation(builtin));
    for (const loading of plugins.values())
      tasks.push(loading.then(({ remote }) => operation(remote)));
    await Promise.all(tasks);
  }
  return {
    startIfEnabled,
    management,
    encryptedDirect,
    remoteTransport,
    getStatus: () => ({
      enabled: !!agent,
      state,
      connected: state === 'connected',
      hostId: builtin?.host.hostId,
    }),
    forget: (owner: AccountRequestContext, id: string) =>
      each((remote) => remote.forget(owner, id)),
    clear: (owner: AccountRequestContext) => each((remote) => remote.clear(owner)),
    async close() {
      stopped = true;
      agent?.close();
      agent = undefined;
      await starting?.catch(() => undefined);
      await each((remote) => remote.close());
      builtin = undefined;
      plugins.clear();
      await Promise.all(closing.values());
    },
  };
}
