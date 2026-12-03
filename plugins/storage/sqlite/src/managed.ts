import { allocateIdentifiedPrivateFile } from '@hh/fs';
import type { StorageConnectionConfig, StorageManagedProvisionContext } from '@hh/storage/backend';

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
