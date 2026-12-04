import type { StorageMigrationBackend } from '@hh/storage/migration';
import { withSqliteV1MigrationSource } from '../sqlite/direct-migration.js';
import { sqliteV1MigrationReader } from './legacy-source.js';
import type { SqliteV2Layout } from './layout.js';
import { importSqliteV1Data, type SqliteV2MigrationOptions } from './logical-import.js';

/** The source plug-in owns its queue and frozen read transaction for the logical transfer. */
export function copySqliteV1LogicalToV2(
  layout: SqliteV2Layout,
  source: StorageMigrationBackend,
  options?: SqliteV2MigrationOptions,
) {
  return withSqliteV1MigrationSource(source, (database) =>
    importSqliteV1Data(layout, sqliteV1MigrationReader(database), options),
  );
}
