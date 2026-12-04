import type { DataScope } from '@hh/contracts';
import type { MemoryStore, RecentJsonlStore, RecentMemoryStore } from '@hh/memory/storage-ports';
import { createMemoryStore, pendingSqliteMemoryJob } from '../memory/memory.js';
import { createRecentMemoryStore } from '../memory/recent-memory.js';
import { createRecentJsonlStore } from '../memory/recent-jsonl.js';
import type { SqliteV2File, SqliteV2Layout } from './layout.js';
import type { SqliteV2Select } from './storage.js';

export function createSqliteV2Memory(layout: SqliteV2Layout, select: SqliteV2Select) {
  const implementations = new WeakMap<SqliteV2File, ReturnType<typeof create>>();
  function create(file: SqliteV2File) {
    return {
      store: createMemoryStore(file.database),
      recent: createRecentMemoryStore(file.database),
      jsonl: createRecentJsonlStore(file.database),
    };
  }
  function at(file: SqliteV2File) {
    const existing = implementations.get(file);
    if (existing) return existing;
    const result = create(file);
    implementations.set(file, result);
    return result;
  }
  const run = <T>(
    scope: DataScope,
    write: boolean,
    operation: (ports: ReturnType<typeof create>) => Promise<T>,
  ) => select(scope, 'memory', write, (file) => operation(at(file)));
  const memory: MemoryStore = {
    listDocuments: (scope, ...args) =>
      run(scope, false, ({ store }) => store.listDocuments(scope, ...args)),
    browseGraph: (scope, ...args) =>
      run(scope, false, ({ store }) => store.browseGraph(scope, ...args)),
    upsert: (context, input) =>
      run(context.scope, true, ({ store }) => store.upsert(context, input)),
    remove: (context, input) =>
      run(context.scope, true, ({ store }) => store.remove(context, input)),
    get: (scope, id) => run(scope, false, ({ store }) => store.get(scope, id)),
    chunks: (scope, id) => run(scope, false, ({ store }) => store.chunks(scope, id)),
    keywordSearch: (scope, ...args) =>
      run(scope, false, ({ store }) => store.keywordSearch(scope, ...args)),
    vectorCandidates: (scope, ...args) =>
      run(scope, false, ({ store }) => store.vectorCandidates(scope, ...args)),
    graphCandidates: (scope, ...args) =>
      run(scope, false, ({ store }) => store.graphCandidates(scope, ...args)),
    memoryLinks: (scope, profile) =>
      run(scope, false, ({ store }) => store.memoryLinks(scope, profile)),
    recordMemoryLinks: (scope, ...args) =>
      run(scope, true, ({ store }) => store.recordMemoryLinks(scope, ...args)),
    timeCandidates: (scope, ...args) =>
      run(scope, false, ({ store }) => store.timeCandidates(scope, ...args)),
    async configureProfiles(profiles) {
      for (const { scope } of layout.listAgents())
        await run(scope, true, ({ store }) => store.configureProfiles(profiles));
    },
    graphEnabled: (scope, enabled) =>
      run(scope, false, ({ store }) => store.graphEnabled(scope, enabled)),
    setGraphEnabled: (scope, enabled) =>
      run(scope, true, ({ store }) => store.setGraphEnabled(scope, enabled)),
    async recoverJobs() {
      for (const { scope } of layout.listAgents())
        await run(scope, true, ({ store }) => store.recoverJobs());
    },
    async claimJob(kind, profile, enabled = true, excluded = []) {
      const candidates: { scope: DataScope; createdAt: string; id: string }[] = [];
      for (const { scope } of layout.listAgents()) {
        const row = await select(scope, 'memory', false, (file) =>
          pendingSqliteMemoryJob(file.database, kind, profile, enabled, excluded),
        );
        if (row) candidates.push({ scope, createdAt: String(row.created_at), id: String(row.id) });
      }
      candidates.sort(
        (first, second) =>
          first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id),
      );
      for (const candidate of candidates) {
        const claimed = await select(candidate.scope, 'memory', true, (file) => {
          const pending = pendingSqliteMemoryJob(file.database, kind, profile, enabled, excluded);
          return pending?.id === candidate.id
            ? at(file).store.claimJob(kind, profile, enabled, excluded)
            : null;
        });
        if (claimed) return claimed;
      }
      return null;
    },
    deferJob: (job, reason) =>
      run(job.context.scope, true, ({ store }) => store.deferJob(job, reason)),
    clearBackgroundPause: (job) =>
      run(job.context.scope, true, ({ store }) => store.clearBackgroundPause(job)),
    claimGraphBatch: (job, ...args) =>
      run(job.context.scope, true, ({ store }) => store.claimGraphBatch(job, ...args)),
    completeJob: (job, result) =>
      run(job.context.scope, true, ({ store }) => store.completeJob(job, result)),
    failJob: (job, ...args) =>
      run(job.context.scope, true, ({ store }) => store.failJob(job, ...args)),
    jobCounts: (scope, ...args) =>
      run(scope, false, ({ store }) => store.jobCounts(scope, ...args)),
    graphReadyCount: (scope, profile) =>
      run(scope, false, ({ store }) => store.graphReadyCount(scope, profile)),
    graphFailures: (scope, profile) =>
      run(scope, false, ({ store }) => store.graphFailures(scope, profile)),
    retryFailedGraph: (scope, ...args) =>
      run(scope, true, ({ store }) => store.retryFailedGraph(scope, ...args)),
  };

  const recentMemory: RecentMemoryStore = {
    ingest: (scope, ...args) => run(scope, true, ({ recent }) => recent.ingest(scope, ...args)),
    recall: (scope, ...args) => run(scope, false, ({ recent }) => recent.recall(scope, ...args)),
    claim: (scope, ...args) => run(scope, true, ({ recent }) => recent.claim(scope, ...args)),
    finish: (scope, ...args) => run(scope, true, ({ recent }) => recent.finish(scope, ...args)),
    async prune(now, limit) {
      let removed = 0;
      for (const { scope } of layout.listAgents()) {
        if (removed >= limit) break;
        removed += await run(scope, true, ({ recent }) => recent.prune(now, limit - removed));
      }
      return removed;
    },
  };

  const recentJsonl: RecentJsonlStore = {
    importBatch: (scope, ...args) =>
      run(scope, true, ({ jsonl }) => jsonl.importBatch(scope, ...args)),
    remove: (scope, ...args) => run(scope, true, ({ jsonl }) => jsonl.remove(scope, ...args)),
    recall: (scope, ...args) => run(scope, false, ({ jsonl }) => jsonl.recall(scope, ...args)),
    list: (scope, ...args) => run(scope, false, ({ jsonl }) => jsonl.list(scope, ...args)),
  };

  return { memory, recentMemory, recentJsonl };
}
