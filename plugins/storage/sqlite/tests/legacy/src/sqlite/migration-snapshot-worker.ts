import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { sqliteMigrationFingerprint } from '../../../../dist/sqlite/migration-data.js';
import { readSqliteReplicationState } from '@hh/sqlite-replication';

const { file, checkIntegrity } = workerData as { file: string; checkIntegrity: boolean };
const snapshot = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', {
  readOnly: true,
});
let metadata;
try {
  if (checkIntegrity && snapshot.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
    throw new Error('storage_migration_snapshot_corrupt');
  metadata = {
    fingerprint: sqliteMigrationFingerprint(snapshot),
    replicationPoint: readSqliteReplicationState(snapshot)?.point,
  };
} finally {
  snapshot.close();
}
parentPort!.postMessage(metadata);
parentPort!.close();
