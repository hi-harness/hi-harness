import type { DatabaseSync } from 'node:sqlite';

// 回调只做同步数据库操作，事务不会跨越模型或网络等待。
export function transaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    // SQLite 可能已因写入失败自动回滚。
    if (database.isTransaction) database.exec('ROLLBACK');
    throw error;
  }
}
