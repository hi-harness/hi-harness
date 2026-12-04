import {
  openSqliteStorage,
  attachMemorySqlite,
} from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

export async function openMemorySqlite(options) {
  const storage = await openSqliteStorage(options);
  try {
    return { ...storage, ...(await attachMemorySqlite(storage)) };
  } catch (error) {
    await storage.close();
    throw error;
  }
}
