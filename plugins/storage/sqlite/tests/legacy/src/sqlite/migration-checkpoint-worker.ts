import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { identifyPrivateFile } from '@hh/fs';
import {
  storageMigrationIdentityMatches,
  type StorageMigrationIdentity,
} from '@hh/storage/migration';

const identity = workerData as StorageMigrationIdentity;
async function verify() {
  if (
    !identity.fileKey ||
    !storageMigrationIdentityMatches(identity, await identifyPrivateFile(identity.location))
  )
    throw new Error('storage_migration_checkpoint_target_changed');
}
await verify();
const location = pathToFileURL(identity.location);
location.searchParams.set('mode', 'rw');
const database = new DatabaseSync(location);
try {
  await verify();
  database.exec('PRAGMA synchronous=FULL');
  const status = database.prepare('PRAGMA main.wal_checkpoint(PASSIVE)').get();
  if (!status || status.busy !== 0 || status.log !== status.checkpointed)
    throw new Error('storage_migration_checkpoint_incomplete');
  await verify();
} finally {
  database.close();
}
parentPort!.postMessage(null);
parentPort!.close();
