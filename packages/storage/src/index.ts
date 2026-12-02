import type { SqliteStorageHandle, SqliteStorageOptions } from './api.js';
import { openSqliteStorage as openStorage } from './sqlite/database.js';

export type * from './api.js';
export { conversationMessageKey } from './api.js';
export type * from './ports.js';
export type { SqliteStorageHandle as SqliteStorage } from './api.js';
export const openSqliteStorage: (
  options: SqliteStorageOptions | string,
) => Promise<SqliteStorageHandle> = openStorage;
