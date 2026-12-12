import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { hostname } from 'node:os';
import {
  ApplicationError,
  dataScopeKey,
  type RequestContext,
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

export type HubAccessManager = ReturnType<typeof createHubAccessManager>;
export function createHubAccessManager(
  options: RemoteHostOptions & { dataRoot: string; config?: HubAccessFileConfig },
) {
  const { config } = options;
  const root = join(options.dataRoot, 'auth', 'remote-hosts');
  let builtin: RemoteHost | undefined;
  let agent: ReturnType<typeof connectHostToHub> | undefined;
  let state: HubState = 'disconnected';
  const plugins = new Map<string, Promise<{ remote: RemoteHost; refs: number }>>();
  const closing = new Map<string, Promise<void>>();
  let stopped = false;

  async function startIfEnabled() {
    if (!config?.relayUrl || config.enabled === false) return;
    const relayUrl = relayOrigin(config.relayUrl, config);
    builtin = await createRemoteHost(join(root, 'builtin'), options);
    agent = connectHostToHub({
      relayUrl,
      secureHost: builtin.host,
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
    remoteTransport,
    getStatus: () => ({
      enabled: !!builtin,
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
      await each((remote) => remote.close());
      builtin = undefined;
      plugins.clear();
      await Promise.all(closing.values());
    },
  };
}
