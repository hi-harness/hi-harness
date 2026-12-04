import type { DatabaseSync } from 'node:sqlite';

export { scopeValues } from './scope.js';
export { transaction } from '@hh/sqlite-replication';

export interface SqliteQueue {
  runSqlite<T>(operation: (database: DatabaseSync) => T | Promise<T>): Promise<T>;
}
