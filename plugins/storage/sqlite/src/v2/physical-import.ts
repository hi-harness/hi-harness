import { identifyPrivateFile } from '@hh/fs';
import type { StorageFileUpgradeOptions } from '@hh/storage/backend';
import { DatabaseSync } from 'node:sqlite';
import { sqliteMigrationFingerprintInBatches } from '../sqlite/migration-data.js';
import type { SqliteV2Layout } from './layout.js';
import { sqliteV1MigrationReader } from './legacy-source.js';
import { importSqliteV1Data, type SqliteV2MigrationOptions } from './logical-import.js';

/** Read one SQLite snapshot and leave source verification to the publisher. */
export async function copySqliteV1FileToV2(
  target: SqliteV2Layout,
  source: { readonly location: string; readonly fileKey: string },
  options?: SqliteV2MigrationOptions & Pick<StorageFileUpgradeOptions, 'onSourceFingerprint'>,
) {
  const { location, fileKey } = source;
  async function checkSourceIdentity() {
    const actual = await identifyPrivateFile(location);
    if (!fileKey || actual.location !== location || actual.fileKey !== fileKey)
      throw new Error('storage_v2_migration_source_identity_changed');
  }

  if (location === target.shared.path || fileKey === target.shared.identity.fileKey)
    throw new Error('storage_migration_alias');
  await checkSourceIdentity();

  const database = new DatabaseSync(location, { readOnly: true });
  try {
    database.exec('BEGIN');
    // The first read pins the source snapshot, including committed WAL frames.
    database.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get();
    const reader = sqliteV1MigrationReader(database);
    await checkSourceIdentity();
    const report = await importSqliteV1Data(target, reader, options);
    const reportFingerprint = options?.onSourceFingerprint;
    if (reportFingerprint) reportFingerprint(await sqliteMigrationFingerprintInBatches(database));
    await checkSourceIdentity();
    return report;
  } finally {
    database.close();
  }
}
