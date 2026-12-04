import type { SqliteStorageAdapterHandle } from '../sqlite/database.js';
import type { MemoryStore } from '@hh/memory/storage-ports';
import type { RecentMemoryStore } from '@hh/memory/storage-ports';
import type { RecentJsonlStore } from '@hh/memory/storage-ports';
import { createMemoryStore } from '../../../../dist/memory/memory.js';
import { createRecentMemoryStore } from '../../../../dist/memory/recent-memory.js';
import { createRecentJsonlStore } from '../../../../dist/memory/recent-jsonl.js';

/** Bind Memory's stores to the host's existing SQLite connection and operation queue. */
export async function attachMemorySqlite(
  storage: Pick<SqliteStorageAdapterHandle, 'runSqlite'>,
): Promise<{
  memory: MemoryStore;
  recentMemory: RecentMemoryStore;
  recentJsonl: RecentJsonlStore;
}> {
  const { memory, recentMemory, recentJsonl } = await storage.runSqlite((database) => ({
    memory: createMemoryStore(database),
    recentMemory: createRecentMemoryStore(database),
    recentJsonl: createRecentJsonlStore(database),
  }));
  const run = <T>(operation: () => Promise<T>) => storage.runSqlite(operation);
  return {
    recentJsonl: {
      importBatch: (scope, input, now) => run(() => recentJsonl.importBatch(scope, input, now)),
      remove: (scope, id, chunkIds) => run(() => recentJsonl.remove(scope, id, chunkIds)),
      recall: (scope, input) => run(() => recentJsonl.recall(scope, input)),
      list: (scope, input, now) => run(() => recentJsonl.list(scope, input, now)),
    },
    recentMemory: {
      ingest: (scope, input, now) => run(() => recentMemory.ingest(scope, input, now)),
      recall: (scope, input, now) => run(() => recentMemory.recall(scope, input, now)),
      claim: (scope, input, now) => run(() => recentMemory.claim(scope, input, now)),
      finish: (scope, input, now) => run(() => recentMemory.finish(scope, input, now)),
      prune: (now, limit) => run(() => recentMemory.prune(now, limit)),
    },
    memory: {
      listDocuments: (scope, filter, query, limit, cursor) =>
        run(() => memory.listDocuments(scope, filter, query, limit, cursor)),
      browseGraph: (scope, profile, filter, query, limit) =>
        run(() => memory.browseGraph(scope, profile, filter, query, limit)),
      upsert: (context, input) => run(() => memory.upsert(context, input)),
      remove: (context, input) => run(() => memory.remove(context, input)),
      get: (scope, id) => run(() => memory.get(scope, id)),
      chunks: (scope, id) => run(() => memory.chunks(scope, id)),
      keywordSearch: (scope, terms, filter, limit) =>
        run(() => memory.keywordSearch(scope, terms, filter, limit)),
      vectorCandidates: (scope, profile, filter, limit) =>
        run(() => memory.vectorCandidates(scope, profile, filter, limit)),
      graphCandidates: (scope, profile, filter, limit) =>
        run(() => memory.graphCandidates(scope, profile, filter, limit)),
      memoryLinks: (scope, profile) => run(() => memory.memoryLinks(scope, profile)),
      recordMemoryLinks: (scope, profile, links) =>
        run(() => memory.recordMemoryLinks(scope, profile, links)),
      timeCandidates: (scope, window, filter, limit) =>
        run(() => memory.timeCandidates(scope, window, filter, limit)),
      configureProfiles: (profiles) => run(() => memory.configureProfiles(profiles)),
      graphEnabled: (scope, defaultEnabled) =>
        run(() => memory.graphEnabled(scope, defaultEnabled)),
      setGraphEnabled: (scope, enabled) => run(() => memory.setGraphEnabled(scope, enabled)),
      recoverJobs: () => run(() => memory.recoverJobs()),
      claimJob: (kind, profile, graphDefaultEnabled, excludedAccounts) =>
        run(() => memory.claimJob(kind, profile, graphDefaultEnabled, excludedAccounts)),
      deferJob: (job, reason) => run(() => memory.deferJob(job, reason)),
      clearBackgroundPause: (job) => run(() => memory.clearBackgroundPause(job)),
      claimGraphBatch: (anchor, limit, maxContentBytes, graphDefaultEnabled) =>
        run(() => memory.claimGraphBatch(anchor, limit, maxContentBytes, graphDefaultEnabled)),
      completeJob: (job, result) => run(() => memory.completeJob(job, result)),
      failJob: (job, reason, outcome) => run(() => memory.failJob(job, reason, outcome)),
      jobCounts: (scope, kind, profile) => run(() => memory.jobCounts(scope, kind, profile)),
      graphReadyCount: (scope, profile) => run(() => memory.graphReadyCount(scope, profile)),
      graphFailures: (scope, profile) => run(() => memory.graphFailures(scope, profile)),
      retryFailedGraph: (scope, profile, graphDefaultEnabled) =>
        run(() => memory.retryFailedGraph(scope, profile, graphDefaultEnabled)),
    },
  };
}
