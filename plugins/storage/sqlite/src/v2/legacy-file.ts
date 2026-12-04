import { dirname, isAbsolute, join } from 'node:path';
import { identifyPrivateFile, prepareLocalDatabaseFile } from '@hh/fs';
import {
  MissingStorageDataError,
  type StorageConnectionConfig,
  type StorageLocalInspector,
  type StorageOpenContext,
} from '@hh/storage/backend';
import { storageMigrationIdentityMatches } from '@hh/storage/migration';
import { inspectSqliteUsage } from '../local-inspection.js';

export const legacySqliteFormat = {
  type: 'standard',
  format: 'sqlite',
  formatVersion: 1,
  formatComment: 'v1: A single SQLite database per storage instance',
} as const;

export async function identifyLegacySqlite(
  config: StorageConnectionConfig,
  { dataRoot, instanceId }: StorageOpenContext,
) {
  const { databasePath } = config;
  if (
    !/^standard-sqlite-v?1-(?!000)\d{3}$/.test(instanceId) ||
    Object.keys(config).some((key) => key !== 'databasePath') ||
    (databasePath !== undefined && (typeof databasePath !== 'string' || !isAbsolute(databasePath)))
  ) {
    throw new Error('Invalid SQLite v1 storage path');
  }
  const filename =
    databasePath ??
    (instanceId === 'standard-sqlite-1-001'
      ? join(dataRoot, 'db', 'pa.sqlite')
      : join(dataRoot, 'db', 'instances', instanceId, 'pa.sqlite'));
  try {
    const path = await prepareLocalDatabaseFile(filename, { mustExist: true });
    return await identifyPrivateFile(path);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === 'database_file_missing' ||
        (error as NodeJS.ErrnoException).code === 'ENOENT')
    )
      throw new MissingStorageDataError({ cause: error });
    throw error;
  }
}

export const inspectLegacySqlite: StorageLocalInspector = async (config, context, includeUsage) => {
  const identity = await identifyLegacySqlite(config, context);
  if (
    context.expectedIdentity &&
    !storageMigrationIdentityMatches(context.expectedIdentity, identity)
  )
    throw new Error('storage_database_identity_changed');
  const usage = includeUsage
    ? await inspectSqliteUsage([identity.location], undefined, true).catch(() => undefined)
    : undefined;
  return { directory: dirname(identity.location), ...(usage && { usage }) };
};
