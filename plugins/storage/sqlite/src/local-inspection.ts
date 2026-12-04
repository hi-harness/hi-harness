import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { StorageInstanceUsage } from '@hh/contracts';
import { inspectPrivateFile } from '@hh/fs';

async function sidecarSize(path: string): Promise<number> {
  try {
    const file = await inspectPrivateFile(path);
    if (file.location !== path) throw new Error('Invalid SQLite sidecar path');
    return Number(file.size);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

export function countSqliteTables(database: DatabaseSync): number {
  const schema = database
    .prepare(
      `
    SELECT count(*) AS tables FROM pragma_table_list
    WHERE schema = 'main' AND type IN ('table', 'virtual') AND name NOT GLOB 'sqlite_*'
  `,
    )
    .get();
  return Number(schema!.tables);
}

function readSchemaTables(url: URL): number {
  const database = new DatabaseSync(url, { readOnly: true });
  try {
    return countSqliteTables(database);
  } finally {
    database.close();
  }
}

export async function inspectSqliteUsage(
  paths: readonly string[],
  knownTables?: number,
  allowCheckpointedSchema = false,
): Promise<StorageInstanceUsage> {
  let tables = knownTables ?? 0;
  let bytes = 0;
  for (const path of paths) {
    const [main, wal, shm, journal] = await Promise.all([
      inspectPrivateFile(path),
      sidecarSize(path + '-wal'),
      sidecarSize(path + '-shm'),
      sidecarSize(path + '-journal'),
    ]);
    if (main.location !== path) throw new Error('Invalid SQLite database path');
    bytes += Number(main.size) + wal + shm + journal;
    if (knownTables !== undefined) continue;
    const url = pathToFileURL(path);
    // Do not create or recover sidecars when inspecting a closed database.
    if (!wal || !shm) url.searchParams.set('immutable', '1');
    try {
      tables += readSchemaTables(url);
    } catch (error) {
      if (
        !allowCheckpointedSchema ||
        !(error instanceof Error && 'errcode' in error) ||
        ![5, 6].includes(Number(error.errcode) & 0xff)
      )
        throw error;
      // A live legacy backend may hold an exclusive lock. Its schema is stable
      // between upgrades, so inspect the checkpointed schema on that path.
      url.searchParams.set('immutable', '1');
      tables += readSchemaTables(url);
    }
  }
  return { databases: paths.length, tables, bytes };
}
