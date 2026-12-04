import type { DatabaseSync } from 'node:sqlite';

export function beginTransaction(database: DatabaseSync) {
  const nested = database.isTransaction;
  database.exec(nested ? 'SAVEPOINT hh_storage_domain' : 'BEGIN IMMEDIATE');
  return {
    commit() {
      database.exec(nested ? 'RELEASE hh_storage_domain' : 'COMMIT');
    },
    rollback() {
      // A SQLite error may already have rolled back the outer transaction.
      if (database.isTransaction)
        database.exec(
          nested ? 'ROLLBACK TO hh_storage_domain; RELEASE hh_storage_domain' : 'ROLLBACK',
        );
    },
  };
}

// Run synchronous database operations only. The transaction never spans model or network waits.
export function transaction<T>(database: DatabaseSync, operation: () => T): T {
  const scope = beginTransaction(database);
  try {
    const result = operation();
    scope.commit();
    return result;
  } catch (error) {
    scope.rollback();
    throw error;
  }
}

/** Allow local yields while the caller holds the exclusive operation queue. */
export async function queuedTransaction<T>(
  database: DatabaseSync,
  operation: () => Promise<T>,
): Promise<T> {
  const scope = beginTransaction(database);
  try {
    const result = await operation();
    scope.commit();
    return result;
  } catch (error) {
    scope.rollback();
    throw error;
  }
}
