import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { identifyPrivateFile } from '@hh/fs';
import { createLogger } from '@hh/observability';
import {
  storageMigrationIdentityMatches,
  type StorageMigrationIdentity,
} from '@hh/storage/migration';

const largeRestoreBytes = 64 * 1024 * 1024;
const log = createLogger('storage');

function dataVersion(database: DatabaseSync) {
  return database.prepare('PRAGMA main.data_version').get()?.data_version;
}

async function checkpointInWorker(identity: StorageMigrationIdentity) {
  const worker = new Worker(new URL('./migration-checkpoint-worker.js', import.meta.url), {
    execArgv: [],
    workerData: identity,
  });
  try {
    return await new Promise<void>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('SQLite checkpoint worker exited')));
    });
  } finally {
    await worker.terminate();
  }
}

/** The restore caller retains its target queue and the profile's process-owner lock. */
export async function withRestoreCheckpoint<T>(
  database: DatabaseSync,
  identity: StorageMigrationIdentity,
  bytes: number,
  restore: () => Promise<T>,
): Promise<T> {
  if (
    bytes < largeRestoreBytes ||
    !identity.fileKey ||
    database.prepare('PRAGMA main.locking_mode').get()?.locking_mode !== 'exclusive'
  )
    return restore();

  const previousPages = Number(
    database.prepare('PRAGMA wal_autocheckpoint').get()?.wal_autocheckpoint,
  );
  const version = dataVersion(database);
  const verify = async () => {
    if (
      !storageMigrationIdentityMatches(identity, await identifyPrivateFile(identity.location)) ||
      dataVersion(database) !== version
    )
      throw new Error('storage_migration_checkpoint_target_changed');
  };
  database.exec('PRAGMA wal_autocheckpoint=0');
  try {
    const restored = await restore();
    const mode = database.prepare('PRAGMA main.locking_mode=NORMAL').get()?.locking_mode;
    if (mode === 'normal') {
      try {
        // End a read in normal mode to release the exclusive file lock. The reserved SQLite
        // write lock then blocks all other writers while the worker backfills committed pages.
        database.prepare('PRAGMA main.data_version').get();
        database.exec('BEGIN IMMEDIATE');
        await verify();
        try {
          await checkpointInWorker(identity);
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === 'storage_migration_checkpoint_target_changed'
          )
            throw error;
          log.warn('storage.migration_checkpoint_worker_failed');
        }
      } finally {
        try {
          database.exec('PRAGMA main.locking_mode=EXCLUSIVE');
          if (database.isTransaction) database.exec('ROLLBACK');
          database.exec('BEGIN EXCLUSIVE; COMMIT;');
        } catch (cause) {
          // A third-party reader may have outlived the handoff. Never serve this connection
          // again unless it actually regained the exclusive SQLite lock.
          database.close();
          throw new Error('storage_migration_checkpoint_owner_lost', { cause });
        }
      }
      await verify();
    }
    // The worker backfilled the WAL. Only truncation remains unless the worker failed.
    // Synchronous fallback retains the old durability behavior without replaying the restore.
    if (database.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get()?.busy !== 0)
      throw new Error('storage_migration_checkpoint_busy');
    return restored;
  } finally {
    if (database.isOpen) database.exec('PRAGMA wal_autocheckpoint=' + previousPages);
  }
}
