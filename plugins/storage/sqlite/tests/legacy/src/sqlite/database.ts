import { GoalListVersions } from '../../../../dist/sqlite/goal-versions.js';
import { createHistoryReader } from '../../../../dist/sqlite/history-read.js';
import { observeSqliteQueue } from '@hh/observability';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { identifyPrivateFile, prepareLocalDatabaseFile, preparePrivateFile } from '@hh/fs';
import type { SqliteStorageHandle, SqliteStorageOptions } from '@hh/storage';
import {
  MissingStorageDataError,
  type StorageOpenMode,
  type StorageSynchronousTopology,
  type StorageSynchronousWrites,
} from '@hh/storage/backend';
import {
  storageMigrationIdentityMatches,
  type LegacyCollectionRouting,
  type StorageMigrationIdentity,
} from '@hh/storage/migration';
import { checkCurrentSqliteSchema, migrate } from './migrate.js';
import { createGoalStore } from '../../../../dist/sqlite/goals.js';
import { createTaskStore } from '../../../../dist/sqlite/tasks.js';
import { createGoalProgressStore } from '../../../../dist/sqlite/goal-progress.js';
import { createRecordCache, recordTransaction } from '../../../../dist/sqlite/records.js';
import { createAccountStore } from '../../../../dist/sqlite/accounts.js';
import { assertAccountScope, assertDataScope } from '@hh/contracts';
import type { StorageReplicationBackend } from '@hh/storage/replication';
import {
  SqliteReplication,
  sqliteLegacyWritesProtocol,
  sqliteSplitWritesProtocol,
  stageSynchronousWrite,
} from '@hh/sqlite-replication';

export interface SqliteStorageAdapterHandle extends SqliteStorageHandle {
  /** Bind a trusted SQLite adapter to this connection's queue. Do not nest queued calls. */
  runSqlite<T>(operation: (database: DatabaseSync) => T | Promise<T>): Promise<T>;
  /** Internal maintenance on the same queue, without producing a business frame. */
  runSqliteControl<T>(
    operation: (database: DatabaseSync, replication: SqliteReplication) => T | Promise<T>,
    invalidateRecords?: boolean,
  ): Promise<T>;
  readonly replication: StorageReplicationBackend;
  readonly synchronousWrites: StorageSynchronousWrites;
}

export async function openSqliteStorage(
  options: SqliteStorageOptions | string,
  mode: StorageOpenMode = 'create-or-adopt',
  expectedIdentity?: StorageMigrationIdentity,
  routing: LegacyCollectionRouting = {},
): Promise<SqliteStorageAdapterHandle> {
  if (typeof options !== 'string' && !path.isAbsolute(options.dataRoot))
    throw new Error('dataRoot must be an absolute directory');
  if (mode === 'provision-managed' && !expectedIdentity?.fileKey)
    throw new Error('Managed SQLite requires an allocated file identity');
  const mustExist = mode !== 'create-or-adopt';
  const databasePath = await prepareLocalDatabaseFile(
    typeof options === 'string'
      ? options
      : (options.databasePath ?? path.join(options.dataRoot, 'db', 'pa.sqlite')),
    { mustExist, allowEmpty: mode === 'provision-managed' },
  ).catch((error: unknown) => {
    if (error instanceof Error && error.message === 'database_file_missing')
      throw new MissingStorageDataError({ cause: error });
    throw error;
  });
  let location: string | URL = databasePath;
  async function verifyExistingIdentity() {
    if (expectedIdentity) {
      const current = await identifyPrivateFile(databasePath);
      if (!current.fileKey || !storageMigrationIdentityMatches(expectedIdentity, current))
        throw new Error('storage_database_identity_changed');
    }
  }
  if (mustExist) {
    // SQLite itself must refuse to create a file if it disappears after path validation.
    const existing = pathToFileURL(databasePath);
    existing.searchParams.set('mode', 'rw');
    location = existing;
    await verifyExistingIdentity();
  } else {
    await preparePrivateFile(databasePath);
  }
  const database = new DatabaseSync(location, { enableForeignKeyConstraints: true });
  try {
    const exclusive = typeof options === 'string' || options.exclusive === true;
    const replication = new SqliteReplication(database, exclusive);
    if (mustExist) await verifyExistingIdentity();
    if (exclusive) {
      try {
        database.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL;');
        // Initialize the shared WAL index before taking exclusive ownership. SQLite otherwise
        // refuses to return to normal locking when a large restore hands off its checkpoint.
        database.prepare('SELECT count(*) FROM sqlite_schema').get();
        database.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;');
      } catch (error) {
        if (error instanceof Error && 'errcode' in error && [5, 6].includes(Number(error.errcode)))
          throw new Error('storage_in_use', { cause: error });
        throw error;
      }
    }
    replication.assertOpen();
    const result = await migrate(database, typeof options === 'string' ? undefined : options);
    database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    let closed = false;
    let tail: Promise<unknown> = Promise.resolve();
    let closing: Promise<void> | undefined;
    const recordCache = createRecordCache();
    let topology: StorageSynchronousTopology | null = null;
    const pendingWrites = new Set<() => void>();
    // Async event transactions and Goal operations must never overlap on this connection.
    function enqueue<T>(operation: () => Promise<T>): Promise<T> {
      if (closed || !database.isOpen) return Promise.reject(new Error('storage_closed'));
      const work = observeSqliteQueue(tail, () =>
        database.isOpen ? operation() : Promise.reject(new Error('storage_closed')),
      );
      tail = work.catch(() => {});
      return work;
    }
    function run<T>(operation: () => Promise<T>): Promise<T> {
      return enqueue(() => replication.capture(operation, topology, { kind: 'legacy', routing }));
    }
    const versions = new GoalListVersions(
      typeof options === 'string' || options.exclusive === true,
    );
    const goals = createGoalStore(database, versions);
    const tasks = createTaskStore(database, versions);
    const progress = createGoalProgressStore(database);
    const accounts = createAccountStore(database);
    function invalidateCaches() {
      recordCache.clear();
      versions.reset();
    }
    const synchronousWrites: StorageSynchronousWrites = {
      protocol: sqliteLegacyWritesProtocol,
      acceptsWritesFrom: (primary) =>
        primary.protocol === sqliteLegacyWritesProtocol ||
        primary.protocol === sqliteSplitWritesProtocol,
      configure(next) {
        const selected =
          next?.role === 'primary'
            ? ({ role: 'primary', targets: [...next.targets] } as const)
            : next
              ? ({ role: 'peer' } as const)
              : null;
        return enqueue(async () => {
          if (
            selected?.role === 'primary' &&
            (selected.targets.includes(synchronousWrites) ||
              new Set(selected.targets).size !== selected.targets.length)
          )
            throw new Error('storage_synchronous_invalid_targets');
          replication.validateSynchronousTopology(selected);
          topology = selected;
          invalidateCaches();
        });
      },
      checkHealth: () => enqueue(async () => checkCurrentSqliteSchema(database)),
      prepare(mutation) {
        const pending = stageSynchronousWrite(enqueue, () => {
          if (topology?.role !== 'peer') throw new Error('storage_synchronous_target_not_peer');
          const prepared = replication.prepareSynchronousWrite(mutation, {
            from: 'split',
            targetRecordTable: 'records',
          });
          return {
            rollback: prepared.rollback,
            commit() {
              prepared.commit();
              invalidateCaches();
            },
          };
        });
        pendingWrites.add(pending.cancel);
        void pending.completed.then(
          () => pendingWrites.delete(pending.cancel),
          () => pendingWrites.delete(pending.cancel),
        );
        return pending.ready;
      },
    };
    return {
      synchronousWrites,
      runSqliteControl: (operation, invalidateRecords) =>
        enqueue(async () => {
          try {
            return await operation(database, replication);
          } finally {
            if (invalidateRecords) recordCache.clear();
          }
        }),
      replication: {
        state: () => enqueue(async () => replication.state()),
        deactivate: (expected) =>
          enqueue(async () => {
            if (topology) throw new Error('storage_replication_checkpoint_conflict');
            replication.deactivate(expected);
            invalidateCaches();
          }),
        activate: (input) => enqueue(async () => replication.activate(input)),
        read: (point, limits) => enqueue(async () => replication.read(point, limits)),
        projectableDatasets: () => enqueue(async () => replication.projectableDatasets()),
        project: (frame, datasets) => enqueue(async () => replication.project(frame, datasets)),
        apply: (frame) =>
          enqueue(async () => {
            const point = replication.apply(frame);
            recordCache.clear();
            return point;
          }),
        prune: (point) => enqueue(async () => replication.prune(point)),
      },
      runSqlite: (operation) =>
        run(async () => {
          const version = () =>
            database
              .prepare(
                'SELECT total_changes() AS changes, schema_version FROM pragma_schema_version',
              )
              .get()!;
          const before = version();
          try {
            return await operation(database);
          } finally {
            const after = version();
            if (
              before['changes'] !== after['changes'] ||
              before['schema_version'] !== after['schema_version']
            )
              recordCache.clear();
          }
        }),
      accounts: {
        currentGuestId: (tenantId) => run(() => accounts.currentGuestId(tenantId)),
        claimGuest: (account, guest, registration) =>
          run(() => accounts.claimGuest(account, guest, registration)),
        create: (account) => run(() => accounts.create(account)),
        find: (username) => run(() => accounts.find(username)),
        findExternal: (provider, subject) => run(() => accounts.findExternal(provider, subject)),
        get: (tenantId, accountId) => run(() => accounts.get(tenantId, accountId)),
        list: () => run(() => accounts.list()),
        displayName: (tenantId, accountId) => run(() => accounts.displayName(tenantId, accountId)),
        avatarDataUrl: (tenantId, accountId) =>
          run(() => accounts.avatarDataUrl(tenantId, accountId)),
        setAvatar: (tenantId, accountId, dataUrl) =>
          run(() => accounts.setAvatar(tenantId, accountId, dataUrl)),
        setDisplayName: (tenantId, accountId, displayName, expected) =>
          run(() => accounts.setDisplayName(tenantId, accountId, displayName, expected)),
        createSession: (session, now, passwordHash) =>
          run(() => accounts.createSession(session, now, passwordHash)),
        changePassword: (input) => run(() => accounts.changePassword(input)),
        session: (tokenHash, now) => run(() => accounts.session(tokenHash, now)),
        revokeSession: (tokenHash) => run(() => accounts.revokeSession(tokenHash)),
      },
      goals: {
        versions: goals.versions,
        create: (scope, input) => run(() => goals.create(scope, input)),
        createWithCount: (scope, input) => run(() => goals.createWithCount(scope, input)),
        getByOperation: (scope, owner, operationId) =>
          run(() => goals.getByOperation(scope, owner, operationId)),
        createFirst: (scope, input) => run(() => goals.createFirst(scope, input)),
        get: (scope, id) => run(() => goals.get(scope, id)),
        getBySession: (scope, id) => run(() => goals.getBySession(scope, id)),
        list: (scope, query) => run(() => goals.list(scope, query)),
        update: (scope, input) => run(() => goals.update(scope, input)),
        getSession: (scope, id) => run(() => goals.getSession(scope, id)),
      },
      tasks: {
        respondConfirmation: (scope, input) => run(() => tasks.respondConfirmation(scope, input)),
        pendingConfirmations: (scope, principalId) =>
          run(() => tasks.pendingConfirmations(scope, principalId)),
        markConfirmationDelivered: (scope, id) =>
          run(() => tasks.markConfirmationDelivered(scope, id)),
        create: (scope, input, principal) => run(() => tasks.create(scope, input, principal)),
        get: (scope, id) => run(() => tasks.get(scope, id)),
        list: (scope, id, query) => run(() => tasks.list(scope, id, query)),
        counts: (...args) => run(() => tasks.counts(...args)),
        countOpen: (scope, principal, worker, owner) =>
          run(() => tasks.countOpen(scope, principal, worker, owner)),
        listAll: (scope, query) => run(() => tasks.listAll(scope, query)),
        dueGoals: (...args) => run(() => tasks.dueGoals(...args)),
        listTiming: (scope, query) => run(() => tasks.listTiming(scope, query)),
        update: (scope, input, principal) => run(() => tasks.update(scope, input, principal)),
        delete: (scope, input, principal) => run(() => tasks.delete(scope, input, principal)),
      },
      goalProgress: {
        append: (scope, input, quota) => run(() => progress.append(scope, input, quota)),
        list: (scope, subject, query) => run(() => progress.list(scope, subject, query)),
        timeline: (scope, subject, query) => run(() => progress.timeline(scope, subject, query)),
        feed: (scope, ownerId, query) => run(() => progress.feed(scope, ownerId, query)),
        countSince: (scope, subject, since) =>
          run(() => progress.countSince(scope, subject, since)),
      },
      accountTransaction: async (context, operation) => {
        assertAccountScope(context.scope);
        return run(() => recordTransaction(database, context, operation, '', recordCache));
      },
      transaction: async (context, operation) => {
        assertDataScope(context.scope);
        return run(() =>
          recordTransaction(database, context, operation, context.scope.agentId, recordCache),
        );
      },
      readHistory: createHistoryReader(database, (op) => run(async () => op())),
      databasePath,
      ...result,
      close() {
        closed = true;
        for (const cancel of pendingWrites) cancel();
        closing ??= tail
          .then(() => {
            recordCache.clear();
            if (database.isOpen) database.close();
          })
          .catch((error: unknown) => {
            closing = undefined;
            throw error;
          });
        return closing;
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
}
