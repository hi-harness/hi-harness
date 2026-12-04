import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  allocateIdentifiedPrivateFile,
  inspectPrivateCleanupFiles,
  inspectPrivateFile,
  truncateIdentifiedPrivateFile,
} from '@hh/fs';
import type { StorageConnectionConfig, StorageManagedProvisionContext } from '@hh/storage/backend';
import {
  storageMigrationIdentityMatches,
  type StorageMigrationIdentity,
} from '@hh/storage/migration';

export const sqliteDatabaseFile = 'pa.sqlite';
export const sqliteDefaultInstanceId = 'standard-sqlite-1-001';
export const sqliteSidecarFiles = ['pa.sqlite-wal', 'pa.sqlite-shm', 'pa.sqlite-journal'];
export const sqliteOwnershipFile = '.pa.sqlite.ownership';

export function sqliteManagedDirectory(config: StorageConnectionConfig, instanceId: string) {
  if (Object.keys(config).length || !/^standard-sqlite-1-(?!000|001)\d{3}$/.test(instanceId))
    throw new Error('SQLite requires an application-managed instance');
  return ['db', 'instances', instanceId];
}

export function allocateManagedSqliteFile(
  config: StorageConnectionConfig,
  context: StorageManagedProvisionContext,
) {
  if (!context.exclusive)
    throw new Error('Managed SQLite provisioning requires an exclusive owner');
  return allocateIdentifiedPrivateFile(
    context.dataRoot,
    sqliteManagedDirectory(config, context.instanceId),
    sqliteDatabaseFile,
    context.managedOperationId,
    sqliteSidecarFiles,
  );
}

/** Reset an unpublished allocation while retaining the file identity in its ownership receipt. */
export async function resetManagedSqliteFile(
  config: StorageConnectionConfig,
  context: StorageManagedProvisionContext,
  identity: StorageMigrationIdentity,
): Promise<void> {
  const existing = await inspectPrivateFile(identity.location);
  if (!storageMigrationIdentityMatches(identity, existing))
    throw new Error('storage_migration_identity_changed');
  const directory = sqliteManagedDirectory(config, context.instanceId);
  const listSidecars = () =>
    inspectPrivateCleanupFiles(context.dataRoot, directory, sqliteSidecarFiles);
  if (existing.size > 0n || (await listSidecars()).length) {
    // Recover an interrupted backup and verify that no other process owns the unpublished target.
    const url = pathToFileURL(identity.location);
    url.searchParams.set('mode', 'rw');
    const database = new DatabaseSync(url);
    try {
      database.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;');
      database.exec('PRAGMA journal_mode=DELETE;');
    } finally {
      database.close();
    }
  }
  if ((await listSidecars()).length) throw new Error('storage_migration_target_has_sidecars');
  await truncateIdentifiedPrivateFile(identity.location, identity);
}
