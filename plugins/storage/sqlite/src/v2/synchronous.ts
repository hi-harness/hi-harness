import { dataScopeKey, type DataScope } from '@hh/contracts';
import type {
  StorageSynchronousMutation,
  StorageSynchronousTopology,
  StorageSynchronousWrites,
} from '@hh/storage/backend';
import type { LegacyCollectionRouting } from '@hh/storage/migration';
import {
  isLegacySqliteMutation,
  partitionLegacySqliteMutation,
  prepareSynchronousOperations,
  settleSynchronousWrites,
  SqliteReplication,
  sqliteLegacyWritesProtocol,
  sqliteSplitWritesProtocol,
  stageSynchronousWrite,
} from '@hh/sqlite-replication';
import { retryFileLock, runFile, writeFile } from './file-execution.js';
import {
  sqliteV2AgentDomains,
  type SqliteV2AgentDomain,
  type SqliteV2Domain,
  type SqliteV2File,
  type SqliteV2Layout,
} from './layout.js';
import { legacyRecordDomain } from './legacy-record-routing.js';
import { baselineObjects } from './schema-baseline.js';
import type { SqliteV2Execution } from './record-routing.js';

type FileRoute =
  | { readonly domain: 'shared' }
  | { readonly domain: SqliteV2AgentDomain; readonly scope: DataScope };

const peers = new WeakMap<StorageSynchronousWrites, SqliteV2SynchronousStorage>();
const routes = new WeakMap<StorageSynchronousMutation, FileRoute>();
const tableDomains = new Map<string, SqliteV2Domain>(
  (['shared', ...sqliteV2AgentDomains] as const).flatMap((domain) =>
    baselineObjects[domain].map(({ name }) => [name, domain] as const),
  ),
);

function legacyRowRoute(
  dataset: string,
  text: (field: string) => string,
  routing: LegacyCollectionRouting | undefined,
): FileRoute {
  if (dataset === 'records') {
    const scope = { tenantId: text('tenant'), accountId: text('account'), agentId: text('agent') };
    const domain = legacyRecordDomain(
      { scope, collection: text('collection'), id: text('id') },
      routing,
    );
    return domain === 'shared' ? { domain } : { domain, scope };
  }
  const domain = tableDomains.get(dataset);
  if (!domain) throw new Error('storage_replication_invalid_dataset: ' + dataset);
  if (domain === 'shared') return { domain };
  const suffix =
    domain === 'core' && dataset !== 'output_index' && dataset !== 'output_index_scopes'
      ? '_id'
      : '';
  return {
    domain,
    scope: {
      tenantId: text('tenant' + suffix),
      accountId: text('account' + suffix),
      agentId: text('agent' + suffix),
    },
  };
}

export class SqliteV2SynchronousStorage {
  readonly #replication = new WeakMap<SqliteV2File, SqliteReplication>();
  readonly #fileRoutes = new WeakMap<SqliteV2File, FileRoute>();
  readonly #pending = new Set<() => void>();
  #topology: StorageSynchronousTopology | null = null;
  #closed = false;
  #invalidate = () => {};

  constructor(
    private readonly layout: SqliteV2Layout,
    private readonly exclusive: boolean,
  ) {
    peers.set(this.writes, this);
    this.#fileRoutes.set(layout.shared, { domain: 'shared' });
    for (const agent of layout.listAgents()) this.#remember(agent);
  }

  readonly execution: SqliteV2Execution = {
    run: runFile,
    write: async (file, operation) => {
      if (this.#closed) throw new Error('storage_closed');
      const configured = this.#topology;
      if (configured?.role === 'peer') throw new Error('storage_synchronous_target_not_primary');
      if (!configured?.targets.length) return writeFile(file, operation);

      const route = this.#fileRoutes.get(file);
      if (!route) throw new Error('storage_synchronous_missing_file_route');
      // Repair unacknowledged PA provisioning before acquiring the write queue for this file.
      if (route.domain !== 'shared') await this.#ensurePeers(route.scope, configured.targets);
      const replication = this.#replicator(file);
      const targets = configured.targets.map(
        (target): StorageSynchronousWrites => ({
          configure: target.configure.bind(target),
          prepare(mutation) {
            routes.set(mutation, route);
            return target.prepare(mutation);
          },
        }),
      );
      return runFile(file, async () => {
        let entered = false;
        return retryFileLock(
          () =>
            replication.capture(
              () => {
                entered = true;
                return operation();
              },
              { role: 'primary', targets },
              { kind: 'split', recordTable: file.recordTable },
            ),
          // Never invoke the business callback twice, including failures in peer commit.
          () => !entered,
        );
      });
    },
  };

  readonly writes: StorageSynchronousWrites = {
    protocol: sqliteSplitWritesProtocol,
    acceptsWritesFrom: (primary) =>
      peers.has(primary) || primary.protocol === sqliteLegacyWritesProtocol,
    configure: async (next) => {
      if (this.#closed) throw new Error('storage_closed');
      if (next && !this.exclusive) throw new Error('storage_replication_requires_exclusive');
      if (
        next?.role === 'primary' &&
        (next.targets.some(
          (target) =>
            target === this.writes ||
            (!peers.has(target) && target.protocol !== sqliteLegacyWritesProtocol),
        ) ||
          new Set(next.targets).size !== next.targets.length)
      )
        throw new Error('storage_synchronous_invalid_targets');
      this.#topology =
        next?.role === 'primary' ? { role: 'primary', targets: [...next.targets] } : next;
      this.#invalidate();
    },
    checkHealth: () => this.layout.check(),
    prepare: async (mutation) => {
      if (this.#closed) throw new Error('storage_closed');
      if (this.#topology?.role !== 'peer') throw new Error('storage_synchronous_target_not_peer');
      if (isLegacySqliteMutation(mutation)) return this.#prepareLegacyWrite(mutation);
      const route = routes.get(mutation);
      if (!route) throw new Error('storage_synchronous_missing_file_route');
      const file =
        route.domain === 'shared'
          ? this.layout.shared
          : this.layout.getAgent(route.scope)?.files[route.domain];
      // Provisioning must happen before entering a write, never while the source waits here.
      if (!file) throw new Error('storage_synchronous_missing_peer_file');
      return this.#stage(file, mutation);
    },
  };

  async #prepareLegacyWrite(mutation: StorageSynchronousMutation) {
    const destinations = new Map<string, FileRoute>();
    const parts = partitionLegacySqliteMutation(mutation, (dataset, text, routing) => {
      const route = legacyRowRoute(dataset, text, routing);
      const key = route.domain === 'shared' ? 'shared' : route.domain + dataScopeKey(route.scope);
      destinations.set(key, route);
      return key;
    });
    // Finish provisioning on the shared queue before staging any shared writes.
    const writes = await Promise.all(
      [...parts].map(async ([key, part]) => {
        const route = destinations.get(key)!;
        const file =
          route.domain === 'shared'
            ? this.layout.shared
            : (await this.#ensureLocal(route.scope)).files[route.domain];
        return () => this.#stage(file, part, true);
      }),
    );
    const staged = await prepareSynchronousOperations(mutation.operationId, writes);
    return {
      commit: () => settleSynchronousWrites(staged, 'commit'),
      rollback: () => settleSynchronousWrites(staged, 'rollback'),
    };
  }

  #stage(file: SqliteV2File, mutation: StorageSynchronousMutation, fromLegacy = false) {
    const pending = stageSynchronousWrite(
      (operation) => runFile(file, operation),
      () => {
        if (this.#topology?.role !== 'peer') throw new Error('storage_synchronous_target_not_peer');
        const prepared = this.#replicator(file).prepareSynchronousWrite(
          mutation,
          fromLegacy ? { from: 'legacy', targetRecordTable: file.recordTable } : undefined,
        );
        return {
          rollback: prepared.rollback,
          commit: () => {
            prepared.commit();
            this.#invalidate();
          },
        };
      },
    );
    this.#pending.add(pending.cancel);
    void pending.completed.then(
      () => this.#pending.delete(pending.cancel),
      () => this.#pending.delete(pending.cancel),
    );
    return pending.ready;
  }

  setCacheInvalidation(invalidate: () => void): void {
    this.#invalidate = invalidate;
  }

  async ensureAgent(scope: DataScope) {
    if (this.#closed) throw new Error('storage_closed');
    const topology = this.#topology;
    const current = this.layout.getAgent(scope);
    if (topology?.role === 'peer' && !current)
      throw new Error('storage_synchronous_target_not_primary');
    // A promoted peer can have a local reservation that the former primary never received.
    if (topology?.role === 'primary') await this.#ensurePeers(scope, topology.targets);
    return current ?? this.#ensureLocal(scope);
  }

  stop(): void {
    this.#closed = true;
    for (const cancel of this.#pending) cancel();
  }

  async #ensurePeers(scope: DataScope, targets: readonly StorageSynchronousWrites[]) {
    const missing = targets.flatMap((target) => {
      const peer = peers.get(target);
      return peer && !peer.layout.getAgent(scope) ? [peer] : [];
    });
    if (missing.length) await Promise.all(missing.map((peer) => peer.#ensureLocal(scope)));
  }

  async #ensureLocal(scope: DataScope) {
    if (this.#closed) throw new Error('storage_closed');
    const agent =
      this.layout.getAgent(scope) ??
      (await runFile(this.layout.shared, () => this.layout.ensureAgent(scope)));
    this.#remember(agent);
    return agent;
  }

  #remember(agent: ReturnType<SqliteV2Layout['listAgents']>[number]) {
    for (const file of Object.values(agent.files)) {
      if (file.domain === 'shared') throw new Error('Invalid SQLite v2 PA domain');
      this.#fileRoutes.set(file, { domain: file.domain, scope: agent.scope });
    }
  }

  #replicator(file: SqliteV2File) {
    let replication = this.#replication.get(file);
    if (!replication) {
      replication = new SqliteReplication(file.database, this.exclusive);
      this.#replication.set(file, replication);
    }
    return replication;
  }
}
