import { openSqliteStorage } from '../../packages/storage/dist/sqlite/index.js';
import { attachMemorySqlite } from '../../packages/memory/dist/sqlite/index.js';

export async function openMemorySqlite(options) {
  const storage = await openSqliteStorage(options);
  try {
    return { ...storage, ...(await attachMemorySqlite(storage)) };
  } catch (error) {
    await storage.close();
    throw error;
  }
}
