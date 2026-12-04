import type { DataScope } from '@hh/contracts';
import type {
  StorageSynchronousMutation,
  StorageSynchronousTopology,
  StorageSynchronousWrites,
} from '@hh/storage/backend';
import { SqliteReplication, sqliteV1SynchronousPeers } from '../sqlite/replication.js';
import { stageSynchronousWrite } from '../sqlite/synchronous-writes.js';
import { retryFileLock, runFile, writeFile } from './file-execution.js';
import type { SqliteV2AgentDomain, SqliteV2File, SqliteV2Layout } from './layout.js';
import type { SqliteV2Execution } from './record-routing.js';

type FileRoute =
  | { readonly domain: 'shared' }
  | { readonly domain: SqliteV2AgentDomain; readonly scope: DataScope };

const peers = new WeakMap<StorageSynchronousWrites, SqliteV2SynchronousStorage>();
const routes = new WeakMap<StorageSynchronousMutation, FileRoute>();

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
            if (sqliteV1SynchronousPeers.has(target))
              replication.markSplitMutation(mutation, file.recordTable);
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
            ),
          // Never invoke the business callback twice, including failures in peer commit.
          () => !entered,
        );
      });
    },
  };

  readonly writes: StorageSynchronousWrites = {
    configure: async (next) => {
      if (this.#closed) throw new Error('storage_closed');
      if (next && !this.exclusive) throw new Error('storage_replication_requires_exclusive');
      if (
        next?.role === 'primary' &&
        (next.targets.some(
          (target) =>
            target === this.writes || (!peers.has(target) && !sqliteV1SynchronousPeers.has(target)),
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
      const route = routes.get(mutation);
      if (!route) throw new Error('storage_synchronous_missing_file_route');
      const file =
        route.domain === 'shared'
          ? this.layout.shared
          : this.layout.getAgent(route.scope)?.files[route.domain];
      // Provisioning must happen before entering a write, never while the source waits here.
      if (!file) throw new Error('storage_synchronous_missing_peer_file');
      const pending = stageSynchronousWrite(
        (operation) => runFile(file, operation),
        () => {
          if (this.#topology?.role !== 'peer')
            throw new Error('storage_synchronous_target_not_peer');
          const prepared = this.#replicator(file).prepareSynchronousWrite(mutation);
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
    },
  };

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
