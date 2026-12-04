import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  createPrivateFile,
  createPrivateTempDirectory,
  hashLocalFile,
  identifyPrivateFile,
  inspectPrivateFile,
  localFileSize,
  readLocalFileChunks,
  removeDirectory,
} from '@hh/fs';
import type { StorageFormatKey } from '@hh/storage/backend';
import {
  storageMigrationAliases,
  storageMigrationFingerprintMatches,
  storageMigrationIdentityMatches,
  type StorageFollowerRebaseline,
  type StorageMigrationBackend,
  type StorageMigrationRestoreOptions,
  type StorageMigrationSnapshot,
} from '@hh/storage/migration';
import type { SqliteStorageAdapterHandle } from './database.js';
import { registerSqliteMigrationSource } from './direct-migration.js';
import { withRestoreCheckpoint } from './migration-checkpoint.js';
import {
  copySqliteMigrationData,
  sqliteMigrationDataset,
  sqliteMigrationFingerprintInBatches,
} from '../../../../dist/sqlite/migration-data.js';
import { queuedTransaction } from '@hh/sqlite-replication';

const maxChunkBytes = 64 * 1024;

async function receiveSnapshot(snapshot: StorageMigrationSnapshot, file: string): Promise<void> {
  if (!Number.isSafeInteger(snapshot.byteLength) || snapshot.byteLength < 1)
    throw new Error('storage_migration_invalid_snapshot_size');
  const output = await createPrivateFile(file);
  const digest = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of snapshot.bytes()) {
      if (
        !(chunk instanceof Uint8Array) ||
        chunk.byteLength === 0 ||
        chunk.byteLength > maxChunkBytes ||
        bytes + chunk.byteLength > snapshot.byteLength
      )
        throw new Error('storage_migration_invalid_snapshot_chunk');
      digest.update(chunk);
      await output.writeFile(chunk);
      bytes += chunk.byteLength;
    }
  } finally {
    await output.close();
  }
  if (bytes !== snapshot.byteLength || digest.digest('hex') !== snapshot.sha256)
    throw new Error('storage_migration_snapshot_checksum_mismatch');
}

async function inspectSnapshotFile(file: string, checkIntegrity: boolean) {
  // These private copies are immutable. Never open either live database from the worker.
  const worker = new Worker(new URL('./migration-snapshot-worker.js', import.meta.url), {
    execArgv: [],
    workerData: { file, checkIntegrity },
  });
  try {
    return await new Promise<Pick<StorageMigrationSnapshot, 'fingerprint' | 'replicationPoint'>>(
      (resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', () => reject(new Error('SQLite snapshot inspection worker exited')));
      },
    );
  } finally {
    await worker.terminate();
  }
}

async function describeSnapshot(
  file: string,
  directory: string,
  format: StorageFormatKey,
  sourceIdentity: StorageMigrationSnapshot['sourceIdentity'],
): Promise<StorageMigrationSnapshot> {
  const [byteLength, sha256] = await Promise.all([
    localFileSize(file),
    hashLocalFile(file, 'sha256', 'hex'),
  ]);
  if (!byteLength) throw new Error('storage_migration_invalid_snapshot_size');
  const { fingerprint, replicationPoint } = await inspectSnapshotFile(file, false);
  return {
    format: { ...format },
    sourceIdentity,
    fingerprint,
    ...(replicationPoint ? { replicationPoint } : {}),
    byteLength,
    sha256,
    bytes: () => readLocalFileChunks(file),
    async *readDataset(id) {
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        yield* sqliteMigrationDataset(database, id);
      } finally {
        database.close();
      }
    },
    close: () => removeDirectory(directory),
  };
}

async function verifySnapshotFile(file: string, snapshot: StorageMigrationSnapshot) {
  const evidence = await inspectPrivateFile(file);
  const { fingerprint, replicationPoint: point } = await inspectSnapshotFile(file, true);
  if (
    point?.epoch !== snapshot.replicationPoint?.epoch ||
    point?.sequence !== snapshot.replicationPoint?.sequence
  )
    throw new Error('storage_migration_snapshot_checkpoint_mismatch');
  if (!storageMigrationFingerprintMatches(snapshot.fingerprint, fingerprint))
    throw new Error('storage_migration_snapshot_fingerprint_mismatch');
  return evidence;
}

export async function createSqliteMigration(
  storage: SqliteStorageAdapterHandle,
  format: StorageFormatKey,
): Promise<StorageMigrationBackend> {
  const openedIdentity = await identifyPrivateFile(storage.databasePath);
  async function identify() {
    const identity = await identifyPrivateFile(storage.databasePath);
    if (!storageMigrationIdentityMatches(identity, openedIdentity))
      throw new Error('storage_migration_identity_changed');
    return identity;
  }
  async function restore(
    snapshot: StorageMigrationSnapshot,
    options?: StorageMigrationRestoreOptions,
    proof?: StorageFollowerRebaseline,
  ) {
    if (
      snapshot.format.type !== format.type ||
      snapshot.format.format !== format.format ||
      snapshot.format.formatVersion !== format.formatVersion
    )
      throw new Error('storage_migration_incompatible_format');
    if (storageMigrationAliases(snapshot.sourceIdentity, await identify()))
      throw new Error('storage_migration_alias');
    const directory = await createPrivateTempDirectory('hh-storage-restore-');
    try {
      const file = join(directory, 'snapshot.sqlite');
      await receiveSnapshot(snapshot, file);
      const verifiedFile = await verifySnapshotFile(file, snapshot);
      return await storage.runSqliteControl(async (database, replication) => {
        const identity = await identify();
        if (
          proof &&
          (!identity.fileKey || !storageMigrationIdentityMatches(proof.targetIdentity, identity))
        )
          throw new Error('storage_migration_identity_changed');
        const currentFile = await inspectPrivateFile(file);
        if (
          !storageMigrationIdentityMatches(verifiedFile, currentFile) ||
          currentFile.size !== BigInt(snapshot.byteLength) ||
          currentFile.mtimeNs !== verifiedFile.mtimeNs ||
          currentFile.ctimeNs !== verifiedFile.ctimeNs
        )
          throw new Error('storage_migration_snapshot_identity_changed');
        return withRestoreCheckpoint(database, identity, snapshot.byteLength, async () => {
          database
            .prepare('ATTACH DATABASE ? AS migration_snapshot')
            .run(pathToFileURL(file).href + '?mode=ro&immutable=1');
          try {
            const expectedTarget = proof?.expectedTarget ?? options?.expectedTarget;
            const restoreData = async () => {
              const current = await sqliteMigrationFingerprintInBatches(database);
              const alreadyRestored = storageMigrationFingerprintMatches(
                current,
                snapshot.fingerprint,
              );
              if (!proof && alreadyRestored) return current;
              if (expectedTarget && !storageMigrationFingerprintMatches(current, expectedTarget))
                throw new Error('storage_migration_target_changed');
              if (alreadyRestored) return current;
              if (current.schemaVersion !== snapshot.fingerprint.schemaVersion)
                throw new Error('storage_migration_incompatible_schema');
              if (!expectedTarget && current.datasets.some(({ rowCount }) => rowCount > 0))
                throw new Error('storage_migration_target_not_empty');
              await copySqliteMigrationData(database, 'migration_snapshot', 'main');
              const restored = await sqliteMigrationFingerprintInBatches(database);
              if (!storageMigrationFingerprintMatches(restored, snapshot.fingerprint))
                throw new Error('storage_migration_target_mismatch');
              return restored;
            };
            if (!proof) return await queuedTransaction(database, restoreData);
            const point = snapshot.replicationPoint;
            if (!point) throw new Error('storage_replication_snapshot_checkpoint_missing');
            return await replication.replaceFollower(proof.previousPoint, point, restoreData);
          } finally {
            database.exec('DETACH DATABASE migration_snapshot');
          }
        });
      }, true);
    } finally {
      await removeDirectory(directory);
    }
  }
  const migration: StorageMigrationBackend = {
    identify,
    inspect: () =>
      storage.runSqliteControl(async (database) => {
        await identify();
        return sqliteMigrationFingerprintInBatches(database);
      }),
    async snapshot() {
      const directory = await createPrivateTempDirectory('hh-storage-baseline-');
      try {
        const file = join(directory, 'snapshot.sqlite');
        await (await createPrivateFile(file)).close();
        const sourceIdentity = await storage.runSqliteControl(async (database) => {
          const before = await identify();
          await backup(database, file);
          await identify();
          return before;
        });
        return await describeSnapshot(file, directory, format, sourceIdentity);
      } catch (error) {
        await removeDirectory(directory);
        throw error;
      }
    },
    restore: (snapshot, options) => restore(snapshot, options),
    rebaseline: (snapshot, proof) => restore(snapshot, undefined, proof),
  };
  registerSqliteMigrationSource(migration, storage, format);
  return migration;
}
