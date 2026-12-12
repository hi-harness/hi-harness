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
  const directory = join(options.dataRoot, 'auth', 'remote-hosts', 'builtin');
  let builtin: RemoteHost | undefined;
  let starting: Promise<RemoteHost> | undefined;
  let agent: ReturnType<typeof connectHostToHub> | undefined;
  let state: HubState = 'disconnected';
  const plugins = new Map<string, number>();
  let pluginHub: string | undefined;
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
    starting ??= createRemoteHost(directory, {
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

  // A relay's claimed network address cannot block a peer on the local listener.
  const directAddress = (ip: string) => (ip ? 'direct:' + ip : '');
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
      return host.handleRpcEnvelope(
        frame as Parameters<typeof host.handleRpcEnvelope>[0],
        directAddress(ip),
      );
    },
    stream(callbacks) {
      return active().host.attachSyncStream({
        ...callbacks,
        clientIp: directAddress(callbacks.clientIp),
      });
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
    function current(expected: string) {
      requirePath(expected);
      if (!plugins.has(key)) throw new ApplicationError('unavailable', 'Connector is inactive');
      return active();
    }
    // Legacy connector handles lease the same host. Their management view is owner-scoped.
    const prefix = key + ':';
    const address = (ip?: string) => (ip ? prefix + ip : '');
    return {
      async open(hub) {
        requirePath('/connect', '/configure', '/tls', '/tls-generate');
        const remote = await ensureHost();
        requirePath('/connect', '/configure', '/tls', '/tls-generate');
        const shared = id === 'hub-connector' && !!agent;
        if (shared) {
          if (
            !hub ||
            !config?.relayUrl ||
            hub.relayUrl !== relayOrigin(config.relayUrl, config) ||
            hub.relayToken !== config.relayToken
          )
            throw new ApplicationError(
              'conflict',
              'Runtime Hub already connected with different settings',
            );
        } else if (id === 'hub-connector') {
          if (pluginHub) throw new ApplicationError('conflict', 'Hub connector already active');
          pluginHub = key;
        }
        plugins.set(key, (plugins.get(key) ?? 0) + 1);
        const { host } = remote;
        const group = remote.groupOf(owner.scope);
        const streams = new Set<() => void>();
        let closed = false;
        return {
          hostId: host.hostId,
          ...(shared
            ? { sharedHubState: (): HubState => (closed || stopped ? 'disconnected' : state) }
            : {}),
          async handleRpcEnvelope(frame, ip) {
            if (closed || stopped)
              throw new ApplicationError('unavailable', 'Connector is inactive');
            return host.handleRpcEnvelope(
              frame as Parameters<typeof host.handleRpcEnvelope>[0],
              address(ip),
              group,
            );
          },
          attachSyncStream({ clientIp, send, close }) {
            if (closed || stopped)
              throw new ApplicationError('unavailable', 'Connector is inactive');
            const stream = host.attachSyncStream({
              group,
              clientIp: address(clientIp),
              send,
              close() {
                streams.delete(stream.close);
                close();
              },
            });
            streams.add(stream.close);
            return stream;
          },
          listDevices: () => (closed || stopped ? [] : remote.list(owner, true)),
          blockedList: () =>
            closed || stopped
              ? []
              : host
                  .blockedList()
                  .filter((item) => item.ip.startsWith(prefix))
                  .map((item) => ({ ...item, ip: item.ip.slice(prefix.length) })),
          closeAll() {
            if (closed) return;
            closed = true;
            for (const close of streams) close();
            const refs = (plugins.get(key) ?? 0) - 1;
            if (refs > 0) plugins.set(key, refs);
            else {
              plugins.delete(key);
              if (pluginHub === key) pluginHub = undefined;
            }
          },
        };
      },
      async createPairInvite(input) {
        const remote = current('/pair-invite');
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
        return current('/pair-clear').clear(owner);
      },
      async renameDevice(deviceId, alias) {
        return current('/rename-device').rename(owner, deviceId, alias, true);
      },
      async revokeDevice(deviceId) {
        return current('/revoke').revoke(owner, deviceId);
      },
      async unblockIp(ip) {
        return current('/unblock').host.unblockIp(address(ip));
      },
    };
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
    forget: (owner: AccountRequestContext, id: string) => builtin?.forget(owner, id),
    clear: (owner: AccountRequestContext) => builtin?.clear(owner),
    async close() {
      stopped = true;
      agent?.close();
      agent = undefined;
      await starting?.catch(() => undefined);
      await builtin?.close();
      builtin = undefined;
      plugins.clear();
    },
  };
}
