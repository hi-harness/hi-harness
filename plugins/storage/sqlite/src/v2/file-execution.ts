import { setTimeout } from 'node:timers/promises';
import { observeSqliteQueue } from '@hh/observability';
import { beginTransaction } from '../sqlite/transaction.js';
import type { SqliteV2File } from './layout.js';

interface FileQueue {
  tail: Promise<void>;
  stopped: boolean;
}

const queues = new WeakMap<SqliteV2File, FileQueue>();
const lockWaitMs = 1_000;

function queueFor(file: SqliteV2File): FileQueue {
  let queue = queues.get(file);
  if (!queue) {
    queue = { tail: Promise.resolve(), stopped: false };
    queues.set(file, queue);
  }
  return queue;
}

export function runFile<T>(file: SqliteV2File, operation: () => T | Promise<T>): Promise<T> {
  const queue = queueFor(file);
  if (queue.stopped || !file.database.isOpen) return Promise.reject(new Error('storage_closed'));
  const work = observeSqliteQueue(queue.tail, async () => {
    if (!file.database.isOpen) throw new Error('storage_closed');
    return operation();
  });
  queue.tail = work.then(
    () => {},
    () => {},
  );
  return work;
}

/** Close admission to this file and wait for work already accepted. */
export function stopFile(file: SqliteV2File): Promise<void> {
  const queue = queueFor(file);
  queue.stopped = true;
  return queue.tail;
}

function isBusy(error: unknown): boolean {
  return (
    error instanceof Error &&
    'errcode' in error &&
    typeof error.errcode === 'number' &&
    (error.errcode & 0xff) === 5
  );
}

/** Wait for SQLite's writer lock without holding the JavaScript event loop. */
export async function retryFileLock<T>(
  operation: () => T | Promise<T>,
  mayRetry: () => boolean = () => true,
): Promise<T> {
  const deadline = performance.now() + lockWaitMs;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!isBusy(error) || performance.now() >= deadline || !mayRetry()) throw error;
      await setTimeout(10);
    }
  }
}

export function writeFile<T>(file: SqliteV2File, operation: () => T | Promise<T>): Promise<T> {
  return runFile(file, async () => {
    const transaction = await retryFileLock(() => beginTransaction(file.database));
    try {
      const result = await operation();
      transaction.commit();
      return result;
    } catch (error) {
      transaction.rollback();
      throw error;
    }
  });
}
