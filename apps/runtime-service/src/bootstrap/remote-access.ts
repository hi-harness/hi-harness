import { isLocalRegularFile } from '@hi-harness/fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import {
  ApplicationError,
  type EncryptedRoute,
  type AccountRequestContext,
} from '@hi-harness/contracts';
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

export type RemoteAccessManager = ReturnType<typeof createRemoteAccessManager>;
export function createRemoteAccessManager(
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
    if (!builtin || stopped)
      throw new ApplicationError('unavailable', 'Encrypted transport is inactive');
    return builtin;
  }
  const management: NonNullable<GatewayDependencies['encryptedDevices']> = {
    hubEnabled: !!config?.relayUrl && config.enabled !== false,
    async invite(owner, transport, endpoint) {
      if (transport === 'hub') {
        if (!agent || !config?.relayUrl)
          throw new ApplicationError('unavailable', 'Hub is inactive');
        const invite = await active().invite(owner, {
          relayUrl: relayOrigin(config.relayUrl, config),
          hostName: hostname(),
        });
        return { pairingUri: formatHubPairingUri(invite, config), expiresAt: invite.expiresAt };
      }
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
    async profiles(owner) {
      if (!builtin && !starting && !(await isLocalRegularFile(join(directory, 'host.json'))))
        return new Map();
      return (await ensureHost()).profiles(owner);
    },
    async rename(owner, id, alias) {
      return (await ensureHost()).rename(owner, id, alias);
    },
  };
  return {
    startIfEnabled,
    management,
    encryptedDirect,
    getStatus: () => ({
      enabled: !!agent,
      state,
      connected: state === 'connected',
      hostId: builtin?.host.hostId,
    }),
    forget: (owner: AccountRequestContext, id: string) => builtin?.forget(owner, id),
    async close() {
      stopped = true;
      agent?.close();
      agent = undefined;
      await starting?.catch(() => undefined);
      await builtin?.close();
      builtin = undefined;
    },
  };
}
