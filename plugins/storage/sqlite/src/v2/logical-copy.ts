import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { dataScopeKey } from '@hh/contracts';
import { identifyPrivateFile } from '@hh/fs';
import {
  storageMigrationAliases,
  storageMigrationIdentityMatches,
  type StorageDirectMigrationOptions,
  type StorageMigrationBackend,
  type StorageMigrationDataset,
  type StorageMigrationFingerprint,
} from '@hh/storage/migration';
import {
  copySqliteMigrationData,
  sqliteMigrationFingerprintInBatches,
} from '../sqlite/migration-data.js';
import { queuedTransaction } from '../sqlite/transaction.js';
import { runFile } from './file-execution.js';
import { sqliteV2AgentDomains, type SqliteV2File, type SqliteV2Layout } from './layout.js';

const copies = new WeakMap<StorageMigrationBackend, SqliteV2Layout>();
const instanceTables = ['storage_metadata'];

export function registerSqliteV2MigrationSource(
  migration: StorageMigrationBackend,
  layout: SqliteV2Layout,
): void {
  copies.set(migration, layout);
}

export function isSqliteV2MigrationSource(migration: StorageMigrationBackend): boolean {
  return copies.has(migration);
}

function inventory(layout: SqliteV2Layout) {
  const agents = layout
    .listAgents()
    .map((agent) => ({ agent, key: dataScopeKey(agent.scope) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return [
    { id: 'shared', file: layout.shared },
    ...agents.flatMap(({ agent, key }) => {
      const id = createHash('sha256').update(key).digest('hex');
      return sqliteV2AgentDomains.map((domain) => ({
        id: id + ':' + domain,
        file: agent.files[domain],
      }));
    }),
  ];
}

export async function inspectSqliteV2Data(
  layout: SqliteV2Layout,
): Promise<StorageMigrationFingerprint> {
  await layout.check();
  const datasets: StorageMigrationDataset[] = [];
  const hash = createHash('sha256');
  for (const { id, file } of inventory(layout)) {
    const fingerprint = await runFile(file, () =>
      sqliteMigrationFingerprintInBatches(file.database, instanceTables),
    );
    hash.update(JSON.stringify([id, fingerprint.sha256]) + '\n');
    for (const dataset of fingerprint.datasets)
      datasets.push({ ...dataset, id: id + ':' + dataset.id });
  }
  return { schemaVersion: layout.schemaVersion, datasets, sha256: hash.digest('hex') };
}

async function requireIdentity(...files: readonly SqliteV2File[]) {
  for (const { path, identity } of files) {
    if (!storageMigrationIdentityMatches(identity, await identifyPrivateFile(path)))
      throw new Error('storage_migration_identity_changed');
  }
}

async function copyMatchingFile(
  source: SqliteV2File,
  target: SqliteV2File,
  report: (rows: number) => void,
) {
  const location = pathToFileURL(source.path);
  location.searchParams.set('mode', 'ro');
  await runFile(source, async () => {
    await requireIdentity(source, target);
    const db = target.database;
    db.prepare('ATTACH DATABASE ? AS migration_snapshot').run(location.href);
    try {
      await requireIdentity(source, target);
      // Each target is unpublished and empty. An ordinary rollback journal avoids a full WAL copy.
      if (db.prepare('PRAGMA main.journal_mode=DELETE').get()?.journal_mode !== 'delete')
        throw new Error('storage_migration_target_journal_mode');
      await queuedTransaction(db, () =>
        copySqliteMigrationData(db, 'migration_snapshot', 'main', report, instanceTables),
      );
      await requireIdentity(source, target);
    } finally {
      db.exec('DETACH DATABASE migration_snapshot');
      if (db.prepare('PRAGMA main.journal_mode=WAL').get()?.journal_mode !== 'wal')
        throw new Error('storage_migration_target_journal_mode');
    }
  });
}

/** Copy business rows between equivalent layouts while startup owns both instances. */
export async function copySqliteV2Logical(
  target: SqliteV2Layout,
  sourceBackend: StorageMigrationBackend,
  options: StorageDirectMigrationOptions = {},
): Promise<void> {
  const source = copies.get(sourceBackend);
  if (!source || source.schemaVersion !== target.schemaVersion)
    throw new Error('storage_migration_incompatible_format');
  if (options.method && options.method !== 'logical')
    throw new Error('storage_migration_unsupported_method');
  if (storageMigrationAliases(source.shared.identity, target.shared.identity))
    throw new Error('storage_migration_alias');
  if (target.listAgents().length) throw new Error('storage_migration_target_not_empty');
  await source.check();
  for (const { scope } of source.listAgents()) await target.ensureAgent(scope);
  await target.check();

  const sourceFiles = inventory(source);
  const targetFiles = new Map(inventory(target).map(({ id, file }) => [id, file]));
  if (sourceFiles.length !== targetFiles.size) throw new Error('storage_migration_target_mismatch');
  const sourceFileKeys = new Set(sourceFiles.map(({ file }) => file.identity.fileKey));
  if ([...targetFiles.values()].some((file) => sourceFileKeys.has(file.identity.fileKey)))
    throw new Error('storage_migration_alias');

  let completed = 0;
  for (const { id, file } of sourceFiles) {
    const destination = targetFiles.get(id);
    if (!destination) throw new Error('storage_migration_target_mismatch');
    await copyMatchingFile(file, destination, (rows) => {
      completed += rows;
      options.onProgress?.({ completed });
    });
  }
  await source.check();
  await target.check();
}
