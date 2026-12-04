import type { SqliteStorageHandle } from '@hh/storage';
import { createReadOnlyHistoryReader } from '../sqlite/history-read.js';
import type { SqliteV2Layout } from './layout.js';

export function createV2HistoryReader(
  layout: SqliteV2Layout,
  read = createReadOnlyHistoryReader(
    (scope) => layout.getAgent(scope)?.files.conversations.identity,
  ),
) {
  const pending = new Set<ReturnType<SqliteStorageHandle['readHistory']>>();
  let closed = false;
  const history: SqliteStorageHandle['readHistory'] = async (...args) => {
    if (closed) throw new Error('storage_closed');
    const work = read(...args);
    pending.add(work);
    try {
      return await work;
    } finally {
      pending.delete(work);
    }
  };
  return Object.assign(history, {
    async close() {
      closed = true;
      await Promise.allSettled(pending);
    },
  });
}
