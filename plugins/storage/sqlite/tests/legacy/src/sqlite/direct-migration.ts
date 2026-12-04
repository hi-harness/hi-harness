import { backup, DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { identifyPrivateFile, localFileSize } from '@hh/fs';
import {
  StorageCheckError,
  storageFormatKey,
  type StorageCheckResult,
  type StorageFormatKey,
} from '@hh/storage/backend';
import {
  storageMigrationAliases,
  storageMigrationIdentityMatches,
  type StorageDirectMigrationOptions,
  type StorageMigrationBackend,
  type StorageMigrationIdentity,
} from '@hh/storage/migration';
import type { SqliteStorageAdapterHandle } from './database.js';
import {
  copySqliteMigrationData,
  countSqliteMigrationRows,
} from '../../../../dist/sqlite/migration-data.js';
import { clearCopiedSqliteReplication } from '@hh/sqlite-replication';
import { queuedTransaction } from '@hh/sqlite-replication';

export const sqliteStorageFormat = {
  type: 'standard',
  format: 'sqlite',
  formatVersion: 1,
} as const;
const sources = new WeakMap<StorageMigrationBackend, SqliteStorageAdapterHandle>();

export function registerSqliteMigrationSource(
  migration: StorageMigrationBackend,
  handle: SqliteStorageAdapterHandle,
  format: StorageFormatKey,
): void {
  if (storageFormatKey(format) === storageFormatKey(sqliteStorageFormat))
    sources.set(migration, handle);
}

export function assertSqliteMigrationSource(source: StorageMigrationBackend): void {
  if (!sources.has(source)) throw new Error('storage_migration_incompatible_format');
}

/** Hold the v1 queue around a consistent read while the destination is out of service. */
export async function withSqliteV1MigrationSource<Result>(
  source: StorageMigrationBackend,
  operation: (database: DatabaseSync) => Promise<Result>,
): Promise<Result> {
  const handle = sources.get(source);
  if (!handle) throw new Error('storage_migration_incompatible_format');
  return handle.runSqliteControl(async (database) => {
    const identity = await source.identify();
    database.exec('BEGIN');
    try {
      const result = await operation(database);
      if (!storageMigrationIdentityMatches(identity, await source.identify()))
        throw new Error('storage_migration_identity_changed');
      return result;
    } finally {
      if (database.isTransaction) database.exec('ROLLBACK');
    }
  });
}

export async function assertSqliteMigrationDestination(
  source: StorageMigrationBackend,
  target: StorageMigrationIdentity,
): Promise<void> {
  assertSqliteMigrationSource(source);
  if (storageMigrationAliases(await source.identify(), target))
    throw new Error('storage_migration_alias');
  if (!storageMigrationIdentityMatches(target, await identifyPrivateFile(target.location)))
    throw new Error('storage_migration_identity_changed');
}

export async function copySqliteToManagedFile(
  source: StorageMigrationBackend,
  target: StorageMigrationIdentity,
  options: StorageDirectMigrationOptions,
): Promise<void> {
  const handle = sources.get(source);
  if (!handle) throw new Error('storage_migration_incompatible_format');
  const method = options.method ?? 'logical';
  const onProgress = options.onProgress;
  if (method !== 'logical' && method !== 'physical')
    throw new Error('storage_migration_unsupported_method');
  await handle.runSqliteControl(async (database) => {
    await assertSqliteMigrationDestination(source, target);
    if (method === 'physical') {
      // The Backup API opens its own destination connection, which requires a closed target.
      const copiedPages = await backup(database, target.location, {
        rate: 256,
        ...(onProgress && {
          progress: ({ totalPages, remainingPages }) =>
            onProgress({ completed: totalPages - remainingPages, total: totalPages }),
        }),
      });
      await assertSqliteMigrationDestination(source, target);
      const url = pathToFileURL(target.location);
      url.searchParams.set('mode', 'rw');
      const copied = new DatabaseSync(url);
      try {
        clearCopiedSqliteReplication(copied);
      } finally {
        copied.close();
      }
      onProgress?.({ completed: copiedPages, total: copiedPages });
    } else {
      const url = pathToFileURL(target.location);
      url.searchParams.set('mode', 'rw');
      database.prepare('ATTACH DATABASE ? AS migration_target').run(url.href);
      try {
        await assertSqliteMigrationDestination(source, target);
        // The target is unpublished and starts empty. Keep rollback space limited to its schema.
        database.exec('PRAGMA migration_target.journal_mode=DELETE');
        let completed = 0;
        await queuedTransaction(database, () =>
          copySqliteMigrationData(database, 'main', 'migration_target', (rows) => {
            completed += rows;
            onProgress?.({ completed });
          }),
        );
      } finally {
        database.exec('DETACH DATABASE migration_target');
      }
    }
    await assertSqliteMigrationDestination(source, target);
  });
}

export function checkSqliteStorage(
  handle: SqliteStorageAdapterHandle,
  migration: StorageMigrationBackend,
): Promise<StorageCheckResult> {
  return handle.runSqliteControl(async (database) => {
    let metadata: Partial<StorageCheckResult> = {};
    try {
      const { location } = await migration.identify();
      const mainBytes = await localFileSize(location);
      if (mainBytes === null) throw new StorageCheckError('storage_check_file_missing', metadata);
      metadata = { mainBytes };
      const walBytes = (await localFileSize(location + '-wal')) ?? 0;
      metadata = { ...metadata, walBytes };
      const schemaVersion = Number(
        database.prepare('PRAGMA main.user_version').get()?.user_version,
      );
      if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1)
        throw new StorageCheckError('storage_check_invalid_schema_version', metadata);
      metadata = { ...metadata, schemaVersion };
      if (database.prepare('PRAGMA main.quick_check').get()?.quick_check !== 'ok')
        throw new StorageCheckError('storage_check_integrity_failed', metadata);
      if (database.prepare('PRAGMA main.foreign_key_check').get())
        throw new StorageCheckError('storage_check_foreign_key_failed', metadata);
      const rowCount = countSqliteMigrationRows(database);
      metadata = { ...metadata, rowCount };
      await migration.identify();
      return { schemaVersion, rowCount, mainBytes, walBytes };
    } catch (cause) {
      if (cause instanceof StorageCheckError) throw cause;
      throw new StorageCheckError('storage_check_failed', metadata, { cause });
    }
  });
}
