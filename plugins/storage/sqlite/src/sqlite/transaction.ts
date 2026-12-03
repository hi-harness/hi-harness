import type { DatabaseSync } from 'node:sqlite';

// Run synchronous database operations only. The transaction never spans model or network waits.
export function transaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    // SQLite may already have rolled back after a failed write.
    if (database.isTransaction) database.exec('ROLLBACK');
    throw error;
  }
}
