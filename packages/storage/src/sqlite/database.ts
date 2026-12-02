import { GoalListVersions } from './goal-versions.js';
import { createHistoryReader } from './history-read.js';
import { createLogger, observeSqliteQueue } from '@hh/observability';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { prepareLocalDatabaseFile, preparePrivateFile } from '@hh/fs';
import type { SqliteStorageHandle, SqliteStorageOptions } from '../api.js';
import { eventQueueIndexes } from './migrations/0031-event-queues.js';
import { migrate } from './migrate.js';
import { createGoalStore } from './goals.js';
import { createTaskStore } from './tasks.js';
import { createGoalProgressStore } from './goal-progress.js';
import { createRecordCache, recordTransaction } from './records.js';
import { createAccountStore } from './accounts.js';
import { assertAccountScope, assertDataScope } from '@hh/contracts';

export interface SqliteStorageAdapterHandle extends SqliteStorageHandle {
  readonly eventQueueIndexesReady: boolean;
  ensureEventQueueIndexes(
    onProgress?: (completed: number, total: number) => void | Promise<void>,
  ): Promise<void>;
  /** Bind a trusted SQLite adapter to this connection's queue. Do not nest queued calls. */
  runSqlite<T>(operation: (database: DatabaseSync) => T | Promise<T>): Promise<T>;
}

export async function openSqliteStorage(
  options: SqliteStorageOptions | string,
): Promise<SqliteStorageAdapterHandle> {
  if (typeof options !== 'string' && !path.isAbsolute(options.dataRoot))
    throw new Error('dataRoot must be an absolute directory');
  const databasePath = await prepareLocalDatabaseFile(
    typeof options === 'string'
      ? options
      : (options.databasePath ?? path.join(options.dataRoot, 'db', 'pa.sqlite')),
  );
  await preparePrivateFile(databasePath);
  const database = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
  try {
    if (typeof options === 'string' || options.exclusive) {
      try {
        database.exec(
          'PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;',
        );
      } catch (error) {
        if (error instanceof Error && 'errcode' in error && [5, 6].includes(Number(error.errcode)))
          throw new Error('storage_in_use', { cause: error });
        throw error;
      }
    }
    const result = migrate(database, typeof options === 'string' ? undefined : options);
    database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    const indexExists = (name: string) =>
      Boolean(
        database
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='index' AND name=? AND tbl_name='records'",
          )
          .get(name),
      );
    // A previous desktop launch may have recorded v31 but not finished its deferred indexes.
    if (typeof options === 'string' || !options.deferEventQueueIndexes)
      for (const index of eventQueueIndexes) if (!indexExists(index.name)) database.exec(index.sql);
    let eventQueueIndexesReady = eventQueueIndexes.every((index) => indexExists(index.name));
    let closed = false;
    let tail: Promise<unknown> = Promise.resolve();
    let closing: Promise<void> | undefined;
    const recordCache = createRecordCache();
    // Async event transactions and Goal operations must never overlap on this connection.
    function run<T>(operation: () => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new Error('storage_closed'));
      const work = observeSqliteQueue(tail, operation);
      tail = work.catch(() => {});
      return work;
    }
    const versions = new GoalListVersions(
      typeof options === 'string' || options.exclusive === true,
    );
    const goals = createGoalStore(database, versions);
    const tasks = createTaskStore(database, versions);
    const progress = createGoalProgressStore(database);
    const accounts = createAccountStore(database);
    return {
      get eventQueueIndexesReady() {
        return eventQueueIndexesReady;
      },
      ensureEventQueueIndexes: (onProgress) =>
        run(async () => {
          if (eventQueueIndexesReady) return;
          let completed = eventQueueIndexes.filter((index) => indexExists(index.name)).length;
          for (const index of eventQueueIndexes) {
            if (indexExists(index.name)) continue;
            await onProgress?.(completed, eventQueueIndexes.length);
            const started = performance.now();
            const log = createLogger('storage');
            log.info('storage.event_index_started', { index: index.name });
            database.exec('BEGIN IMMEDIATE');
            try {
              database.exec(index.sql);
              database.exec('COMMIT');
            } catch (error) {
              database.exec('ROLLBACK');
              log.error('storage.event_index_failed', {
                index: index.name,
                elapsedMs: Math.round(performance.now() - started),
              });
              throw error;
            }
            log.info('storage.event_index_completed', {
              index: index.name,
              elapsedMs: Math.round(performance.now() - started),
            });
            recordCache.clear();
            completed += 1;
            await onProgress?.(completed, eventQueueIndexes.length);
          }
          eventQueueIndexesReady = true;
        }),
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
        closing ??= tail.then(() => {
          recordCache.clear();
          database.close();
        });
        return closing;
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
}
