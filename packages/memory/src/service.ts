import { withModelUsageSource } from '@hh/model-usage';
import { createHash } from 'node:crypto';
import { createLogger } from '@hh/observability';
import {
  ApplicationError,
  assertDataScope,
  backgroundPauseFor,
  type BackgroundPause,
  type JsonValue,
  type MemoryDocument,
  type MemoryMaintenanceStatus,
  type MemoryRecallResult,
  type MemoryServiceStatus,
  type RequestContext,
} from '@hh/contracts';
import { z } from 'zod';
import type {
  MemoryIndexJob,
  MemoryIndexKind,
  MemoryStore,
  StoredMemoryFact,
} from './memory-api.js';
import type { MemoryService } from './api.js';
import type { RecentMemoryService } from './recent.js';
import type {
  EmbeddingProvider,
  GraphExtractor,
  KnownMemoryEntity,
  MemoryConfiguration,
  MemoryReranker,
} from './ports.js';
import { chunkMemory } from './chunking.js';
import { recallMemory } from './retrieval.js';
import { graphView } from './browse.js';
import { findMemoryConflicts } from './conflicts.js';
import { applyGroundedGraphLinks, applyMemoryLinks, normalizeEntityName } from './links.js';
import { maintainMemoryGraph } from './maintenance.js';
import {
  deleteSchema,
  browseSchema,
  graphBrowseSchema,
  memoryId,
  readStoredDocument,
  upsertSchema,
  validate,
} from './validation.js';

const backgroundWorkLog = createLogger('background-work');
const keywordVersion = 'keyword-zh-en-v2';
const graphBatchDocumentBytes = 1600;
const graphBatchOutputTokensPerDocument = 2048;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
const graphSettingsSchema = z.strictObject({ enabled: z.boolean() });

export interface CreateMemoryServiceOptions {
  storage: MemoryStore;
  canStartBackground?: import('@hh/contracts').BackgroundAdmissionCheck;
  config: MemoryConfiguration;
  embedding?: EmbeddingProvider;
  graph?: GraphExtractor;
  reranker?: MemoryReranker;
  embeddingUnavailableReason?: string;
  graphUnavailableReason?: string;
  graphAvailability?: (context: RequestContext, refresh?: boolean) => Promise<string | undefined>;
  rerankUnavailableReason?: string;
  authorizeGoal?: (context: RequestContext, goalId: string) => Promise<void>;
  recentMemory?: Pick<RecentMemoryService, 'recall'>;
  onError?: (error: unknown) => void;
}
export interface ManagedMemoryService extends MemoryService {
  close(): Promise<void>;
}

const graphModelUnavailable = new Set([
  'graph_model_not_selected',
  'graph_runtime_not_available',
  'graph_native_inference_unsupported',
  'graph_native_cli_missing',
  'graph_model_login_required',
  'graph_model_access_denied',
  'graph_model_configuration_missing',
  'graph_model_provider_ambiguous',
  'model_credential_missing',
  'model_configuration_changed',
  'model_protocol_unavailable',
]);

/** Owns computation and retrieval; SQLite transactions and task publication remain in Storage. */
export async function createMemoryService(
  options: CreateMemoryServiceOptions,
): Promise<ManagedMemoryService> {
  const { storage, config, embedding } = options;
  const extractor = config.graph.llm ? options.graph : undefined;
  const graphBatchSize = Math.min(
    4,
    Math.floor((config.graph.llm?.maxOutputTokens ?? 0) / graphBatchOutputTokensPerDocument),
  );
  // Fact vectors belong to the embedding profile: changing either model rebuilds the graph.
  const graphProfile =
    extractor &&
    (embedding ? hash(extractor.profile + '\u0000' + embedding.profile) : extractor.profile);
  /** Entities already in this Agent's graph, after maintenance merges, for reuse by extraction. */
  async function knownEntities(scope: RequestContext['scope']) {
    let hits;
    try {
      hits = await storage.graphCandidates(scope, graphProfile!, {}, 5000);
    } catch (error) {
      // A graph beyond the read bound still extracts; it just offers no earlier entities.
      if (error instanceof ApplicationError && error.message === 'graph_capacity_exceeded')
        return [];
      throw error;
    }
    const linked = applyMemoryLinks(hits, await storage.memoryLinks(scope, graphProfile!));
    // Each bound identity, and one local entity per written name and type; maintenance later
    // joins the local copies left behind.
    const known = new Map<string, KnownMemoryEntity>();
    for (const { fact } of linked)
      for (const ref of [fact.subject, ...(fact.object ? [fact.object] : [])]) {
        const id =
          ref.identity === 'strong' ? ref.key : ref.type + ':' + normalizeEntityName(ref.name);
        if (!known.has(id))
          known.set(id, {
            key: ref.key,
            name: ref.name,
            type: ref.type,
            subtype: ref.subtype,
            identity: ref.identity,
          });
      }
    return [...known.values()];
  }
  async function embedGraphFacts(context: RequestContext, facts: readonly StoredMemoryFact[]) {
    if (!embedding || !facts.length) return facts;
    const vectors = await embedding.embedPassages(
      facts.map((fact) => fact.statement),
      context,
    );
    return facts.map((fact, index) => ({ ...fact, vector: vectors[index]! }));
  }
  const graph: GraphExtractor | undefined = extractor && {
    profile: graphProfile!,
    request: (context, prompt, signal) => extractor.request(context, prompt, signal),
    async extract(job) {
      const facts = await extractor.extract(job, {
        knownEntities: await knownEntities(job.context.scope),
      });
      return embedGraphFacts(job.context, facts);
    },
    close: () => extractor.close(),
  };
  const rerankEnabled = config.rerank?.enabled ?? Boolean(options.reranker);
  const reranker = rerankEnabled ? options.reranker : undefined;
  const vectorReason =
    options.embeddingUnavailableReason ??
    (config.embedding ? 'model_not_ready' : 'embedding_not_configured');
  const graphReason = !config.graph.llm
    ? 'llm_not_configured'
    : (options.graphUnavailableReason ?? 'graph_provider_unavailable');
  const graphEnabled = (context: RequestContext) =>
    storage.graphEnabled(context.scope, config.graph.enabled);
  const rerankReason = !rerankEnabled
    ? 'configured_off'
    : (options.rerankUnavailableReason ?? 'jev_not_available');
  let stopped = false;
  let budgetRetry: ReturnType<typeof setTimeout> | undefined;
  const workers: Record<
    MemoryIndexKind,
    {
      pendingWake: boolean;
      work: Promise<void> | undefined;
      error: unknown;
    }
  > = {
    vector: { pendingWake: false, work: undefined, error: undefined },
    graph: { pendingWake: false, work: undefined, error: undefined },
  };
  let closePromise: Promise<void> | undefined;
  const maintenance = new Map<
    string,
    { status: MemoryMaintenanceStatus; controller?: AbortController; work?: Promise<void> }
  >();
  const agentKey = (scope: RequestContext['scope']) =>
    JSON.stringify([scope.tenantId, scope.accountId, scope.agentId]);
  const activeRecalls = new Set<ReturnType<typeof recallMemory>>();

  await storage.configureProfiles({
    vector: embedding?.profile ?? null,
    graph: graph?.profile ?? null,
  });
  await storage.recoverJobs();

  function check(context: RequestContext) {
    assertDataScope(context.scope);
    if (stopped || !config.enabled)
      throw new ApplicationError('unavailable', 'memory_store_closed');
  }
  async function authorizeGoal(context: RequestContext, goalId: string | undefined) {
    if (!goalId) return;
    if (!options.authorizeGoal) throw new ApplicationError('forbidden', 'goal_scope_unavailable');
    await options.authorizeGoal(context, goalId);
  }
  async function recordJobFailure(jobs: readonly MemoryIndexJob[], error: unknown) {
    // Shutdown cancels pure computation. Durable claims remain recoverable on restart.
    if (stopped) return;
    const kind = jobs[0]!.kind;
    const reason =
      error instanceof ApplicationError && /^[a-z][a-z0-9_]{0,80}$/.test(error.message)
        ? error.message
        : `${kind}_index_failed`;
    const skipped = kind === 'graph' && graphModelUnavailable.has(reason);
    for (const job of jobs) await storage.failJob(job, reason, skipped ? 'skipped' : 'failed');
    if (!skipped) options.onError?.(error);
  }
  async function admit(job: MemoryIndexJob) {
    if (!job.backgroundPauseReason || !storage.clearBackgroundPause) return true;
    if (!(await storage.clearBackgroundPause(job))) return false;
    backgroundWorkLog.info('background_work.admitted', {
      taskType: job.kind,
      taskId: job.jobId,
      previousReason: job.backgroundPauseReason,
    });
    return true;
  }
  async function execute(job: MemoryIndexJob) {
    try {
      const unavailable = job.kind === 'graph' && (await options.graphAvailability?.(job.context));
      if (stopped) return;
      if (unavailable) {
        await storage.failJob(job, unavailable, 'skipped');
        return;
      }
      const result =
        job.kind === 'vector'
          ? {
              vectors: await embedding!.embedDocuments(
                job.chunks,
                readStoredDocument(job.document).title,
                job.context,
              ),
            }
          : { graph: await graph!.extract(job) };
      await storage.completeJob(job, result);
    } catch (error) {
      await recordJobFailure([job], error);
    }
  }
  async function executeGraph(anchor: MemoryIndexJob) {
    if (
      !extractor?.extractBatch ||
      !storage.claimGraphBatch ||
      graphBatchSize < 2 ||
      anchor.chunks.length !== 1 ||
      Buffer.byteLength(anchor.chunks[0]!.content, 'utf8') > graphBatchDocumentBytes
    )
      return execute(anchor);

    const followers = await storage.claimGraphBatch(
      anchor,
      graphBatchSize - 1,
      graphBatchDocumentBytes,
      config.graph.enabled,
    );
    const jobs = [anchor];
    for (const job of followers) {
      if (stopped) return;
      if (await admit(job)) jobs.push(job);
    }
    if (stopped) return;
    if (jobs.length === 1) return execute(anchor);
    let unavailable: string | undefined;
    let results: ReadonlyMap<string, readonly StoredMemoryFact[] | Error> | undefined;
    try {
      unavailable = await options.graphAvailability?.(anchor.context);
      if (!unavailable && !stopped) {
        const known = await knownEntities(anchor.context.scope);
        if (stopped) return;
        results = await extractor.extractBatch(jobs, { knownEntities: known });
      }
    } catch (error) {
      await recordJobFailure(jobs, error);
      return;
    }
    if (stopped) return;
    if (unavailable) {
      for (const job of jobs) await storage.failJob(job, unavailable, 'skipped');
      return;
    }
    for (const job of jobs) {
      if (stopped) return;
      try {
        const result = results?.get(job.jobId);
        if (result instanceof Error) throw result;
        if (!result) throw new ApplicationError('unavailable', 'graph_invalid_batch_response');
        const facts = await embedGraphFacts(job.context, result);
        if (stopped) return;
        await storage.completeJob(job, { graph: facts });
      } catch (error) {
        await recordJobFailure([job], error);
      }
    }
  }
  async function drain(kind: MemoryIndexKind, provider: EmbeddingProvider | GraphExtractor) {
    const worker = workers[kind];
    const excludedAccounts: { tenantId: string; accountId: string }[] = [];
    do {
      worker.pendingWake = false;
      while (!stopped) {
        const job = await storage.claimJob(
          kind,
          provider.profile,
          config.graph.enabled,
          excludedAccounts,
        );
        if (!job || stopped) break;
        if (options.canStartBackground) {
          let pause: BackgroundPause | undefined;
          try {
            pause = backgroundPauseFor(await options.canStartBackground(job.context));
          } catch (error) {
            pause = { reason: 'background_budget_unavailable' };
            options.onError?.(error);
          }
          if (pause) {
            const deferred = await storage.deferJob(job, pause.reason);
            if (deferred && job.backgroundPauseReason !== pause.reason)
              backgroundWorkLog.info('background_work.blocked', {
                taskType: kind,
                taskId: job.jobId,
                previousReason: job.backgroundPauseReason,
                reason: pause.reason,
                budget: pause.budget,
              });
            excludedAccounts.push({
              tenantId: job.context.scope.tenantId,
              accountId: job.context.scope.accountId,
            });
            if (!budgetRetry && !stopped) {
              budgetRetry = setTimeout(() => {
                budgetRetry = undefined;
                if (!stopped) wake();
              }, 60_000);
              budgetRetry.unref();
            }
            continue;
          }
        }
        if (stopped) break;
        if (!(await admit(job))) continue;
        if (stopped) break;
        await withModelUsageSource(job.context, 'background', () =>
          kind === 'graph' ? executeGraph(job) : execute(job),
        );
      }
    } while (worker.pendingWake && !stopped);
  }
  function wakeWorker(kind: MemoryIndexKind, provider: EmbeddingProvider | GraphExtractor) {
    const worker = workers[kind];
    worker.pendingWake = true;
    if (worker.work || stopped || worker.error) return;
    worker.work = drain(kind, provider)
      .catch((error: unknown) => {
        worker.error = error;
        options.onError?.(error);
      })
      .finally(() => {
        worker.work = undefined;
        if (worker.pendingWake && !stopped && !worker.error) wakeWorker(kind, provider);
      });
  }
  function wake() {
    if (embedding) wakeWorker('vector', embedding);
    if (graph) wakeWorker('graph', graph);
  }
  wake();

  return {
    async conflicts(context, value) {
      check(context);
      const id = validate(memoryId, value);
      const stored = await storage.get(context.scope, id);
      if (!stored || stored.status === 'deleted')
        throw new ApplicationError('not_found', 'memory_not_found');
      const document = readStoredDocument(stored.document);
      await authorizeGoal(context, document.goalId);
      const state =
        !graph || !(await graphEnabled(context))
          ? 'disabled'
          : stored.index.graph.state === 'processing'
            ? 'pending'
            : stored.index.graph.state;
      if (state !== 'ready')
        return { memoryId: id, revision: stored.revision, state, complete: false, conflicts: [] };
      const hits = await storage.graphCandidates(
        context.scope,
        graph!.profile,
        document.goalId ? { goalId: document.goalId } : {},
        5000,
      );
      const linked = applyMemoryLinks(
        hits,
        await storage.memoryLinks(context.scope, graph!.profile),
      );
      const counts = await storage.jobCounts(context.scope, 'graph', graph!.profile);
      const latest = await storage.get(context.scope, id);
      if (latest?.status !== 'active' || latest.revision !== stored.revision)
        throw new ApplicationError('conflict', 'revision_conflict');
      return {
        memoryId: id,
        revision: stored.revision,
        state: 'ready',
        complete: counts.pending + counts.processing + counts.failed === 0,
        conflicts: findMemoryConflicts(linked, id),
      };
    },
    async list(context, value) {
      check(context);
      const input = validate(browseSchema, value);
      await authorizeGoal(context, input.goalId);
      const filter = {
        ...(input.filter?.types ? { types: input.filter.types } : {}),
        ...(input.filter?.sourceKinds ? { sourceKinds: input.filter.sourceKinds } : {}),
        ...(input.filter?.tags ? { tags: input.filter.tags } : {}),
        ...(input.goalId ? { goalId: input.goalId } : {}),
      };
      const rows = await storage.listDocuments(
        context.scope,
        filter,
        input.query,
        input.limit + 1,
        input.cursor,
      );
      const page = rows.slice(0, input.limit);
      return {
        items: page.map((row) => {
          const document = readStoredDocument(row.document);
          return {
            memoryId: row.memoryId,
            revision: row.revision,
            type: document.type ?? null,
            ...(document.title === undefined ? {} : { title: document.title }),
            source: document.source as import('@hh/contracts').MemorySource,
            preview: [...document.content].slice(0, 240).join(''),
            updatedAt: row.updatedAt,
            index: row.index,
          };
        }),
        nextCursor: rows.length > input.limit ? page[page.length - 1]!.memoryId : null,
      };
    },
    async graph(context, value) {
      check(context);
      const input = validate(graphBrowseSchema, value);
      await authorizeGoal(context, input.goalId);
      if (!graph || !(await graphEnabled(context)))
        return { enabled: false, nodes: [], edges: [], facts: [], hasMore: false };
      const filter = {
        ...(input.filter?.types ? { types: input.filter.types } : {}),
        ...(input.filter?.sourceKinds ? { sourceKinds: input.filter.sourceKinds } : {}),
        ...(input.filter?.tags ? { tags: input.filter.tags } : {}),
        ...(input.goalId ? { goalId: input.goalId } : {}),
      };
      const rows = await storage.browseGraph(
        context.scope,
        graph.profile,
        filter,
        input.query,
        input.limit + 1,
      );
      const links = await storage.memoryLinks(context.scope, graph.profile);
      return graphView(
        applyGroundedGraphLinks(rows.slice(0, input.limit), links),
        rows.length > input.limit,
      );
    },
    async upsert(context, value) {
      check(context);
      const input = validate(upsertSchema, value);
      if (Buffer.byteLength(input.content, 'utf8') > 64 * 1024)
        throw new ApplicationError('too_large', 'memory_content_too_large');
      const existing = await storage.get(context.scope, input.memoryId);
      const oldGoalId =
        existing?.status === 'active' ? readStoredDocument(existing.document).goalId : undefined;
      await authorizeGoal(context, oldGoalId);
      if (input.goalId !== oldGoalId) await authorizeGoal(context, input.goalId);
      const chunking = {
        strategy: input.chunking?.strategy ?? config.chunking.strategy,
        maxChars: input.chunking?.maxChars ?? config.chunking.maxChars,
        overlapChars: input.chunking?.overlapChars ?? config.chunking.overlapChars,
      };
      if (chunking.overlapChars >= chunking.maxChars)
        throw new ApplicationError('invalid_request', 'invalid_chunk_overlap');
      const document = {
        ...(input.type === undefined ? {} : { type: input.type }),
        ...(input.title === undefined ? {} : { title: input.title }),
        content: input.content,
        format: input.format,
        source: input.source,
        tags: input.tags ?? [],
        ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
        chunking,
        ...(input.buildGraph === false ? { buildGraph: false as const } : {}),
      };
      const chunks = chunkMemory(document, chunking);
      if (chunks.length > 512) throw new ApplicationError('too_large', 'too_many_memory_chunks');
      const result = await storage.upsert(context, {
        memoryId: input.memoryId,
        operationId: input.operationId,
        expectedRevision: input.expectedRevision,
        requestHash: hash(JSON.stringify(input)),
        contentHash: hash(input.content),
        document: json(document),
        chunks,
        keywordVersion,
        vectorProfile: embedding?.profile ?? null,
        graphProfile: input.buildGraph === false ? null : (graph?.profile ?? null),
        graphNotRequested: input.buildGraph === false,
        graphDefaultEnabled: config.graph.enabled,
      });
      wake();
      if (!result.index) throw new ApplicationError('unavailable', 'invalid_memory_receipt');
      return {
        memoryId: result.memoryId,
        operationId: result.operationId,
        revision: result.revision,
        status: 'accepted',
        index: result.index,
      };
    },
    async recall(context, input) {
      check(context);
      const work = graphEnabled(context)
        .then((graphOn) =>
          recallMemory(
            {
              storage,
              config,
              ...(embedding ? { embedding } : {}),
              vectorUnavailableReason: vectorReason,
              ...(graphOn && graph ? { graphProfile: graph.profile } : {}),
              graphUnavailableReason: graphOn ? graphReason : 'configured_off',
              ...(graphOn && graph && options.graphAvailability
                ? { graphAvailability: options.graphAvailability }
                : {}),
              ...(reranker ? { reranker } : {}),
              rerankEnabled,
              rerankUnavailableReason: rerankReason,
              ...(options.authorizeGoal ? { authorizeGoal: options.authorizeGoal } : {}),
            },
            context,
            input,
          ),
        )
        .then(async (result): Promise<MemoryRecallResult> => {
          if (!input.recent) return result;
          if (options.recentMemory) {
            try {
              const { items } = await options.recentMemory.recall(context, {
                ...input.recent,
                query: input.query,
              });
              return { ...result, recent: { state: 'used', items } };
            } catch (error) {
              if (error instanceof ApplicationError && error.code !== 'unavailable') throw error;
              options.onError?.(error);
            }
          }
          return {
            ...result,
            partial: true,
            recent: {
              state: 'unavailable',
              reason: options.recentMemory ? 'recent_recall_failed' : 'recent_memory_unavailable',
              items: [],
            },
          };
        });
      activeRecalls.add(work);
      try {
        return await work;
      } finally {
        activeRecalls.delete(work);
      }
    },
    async get(context, id) {
      check(context);
      validate(memoryId, id);
      const result = await storage.get(context.scope, id);
      if (!result) return null;
      if (result.status === 'deleted')
        return { memoryId: id, revision: result.revision, status: 'deleted' };
      const document = readStoredDocument(result.document);
      await authorizeGoal(context, document.goalId);
      return {
        ...document,
        type: document.type ?? null,
        memoryId: result.memoryId,
        revision: result.revision,
        status: 'active',
        contentHash: result.contentHash!,
        createdAt: result.createdAt,
        updatedAt: result.updatedAt,
        index: result.index,
      } as MemoryDocument;
    },
    async remove(context, value) {
      check(context);
      const input = validate(deleteSchema, value);
      const existing = await storage.get(context.scope, input.memoryId);
      if (existing?.status === 'active')
        await authorizeGoal(context, readStoredDocument(existing.document).goalId);
      const result = await storage.remove(context, {
        ...input,
        requestHash: hash(JSON.stringify(input)),
      });
      return {
        memoryId: result.memoryId,
        operationId: result.operationId,
        revision: result.revision,
        status: 'deleted',
      };
    },
    async status(context) {
      check(context);
      const enabled = await graphEnabled(context);
      const [jobs, vectorJobs, graphJobs, readyDocuments, failures, availability] =
        await Promise.all([
          storage.jobCounts(context.scope),
          storage.jobCounts(context.scope, 'vector', embedding?.profile),
          storage.jobCounts(context.scope, 'graph', graph?.profile),
          graph ? storage.graphReadyCount(context.scope, graph.profile) : 0,
          graph ? storage.graphFailures(context.scope, graph.profile) : [],
          graph && enabled ? options.graphAvailability?.(context) : undefined,
        ]);
      const skipped = failures.filter((item) => item.outcome === 'skipped');
      const unavailable =
        availability ?? (!options.graphAvailability ? skipped[0]?.reason : undefined);
      const state = (
        kind: MemoryIndexKind,
        counts: typeof jobs,
      ): 'ready' | 'rebuilding' | 'failed' =>
        workers[kind].error
          ? 'failed'
          : counts.pending || counts.processing
            ? 'rebuilding'
            : counts.failed
              ? 'failed'
              : 'ready';
      const result: MemoryServiceStatus = {
        enabled: config.enabled,
        keyword: { state: 'ready', indexVersion: keywordVersion },
        embedding: embedding
          ? {
              state: state('vector', vectorJobs),
              provider: embedding.provider,
              model: embedding.model,
              dimensions: embedding.dimensions,
              indexVersion: embedding.profile,
              ...(workers.vector.error
                ? { reason: 'memory_index_worker_failed' }
                : vectorJobs.failed
                  ? { reason: 'vector_index_failed' }
                  : {}),
            }
          : { state: config.embedding ? 'unavailable' : 'disabled', reason: vectorReason },
        graph: {
          configuredEnabled: enabled,
          effectiveEnabled: enabled && !!graph && !unavailable,
          state: !enabled
            ? 'disabled'
            : !graph || unavailable
              ? 'unavailable'
              : state('graph', graphJobs),
          ...(graph
            ? {
                indexVersion: graph.profile,
                readyDocuments,
                pendingJobs: graphJobs.pending + graphJobs.processing,
                failedJobs: graphJobs.failed,
                skippedJobs: skipped.reduce((total, issue) => total + issue.count, 0),
                ...(failures.length ? { failures } : {}),
                ...(!enabled
                  ? { reason: 'configured_off' }
                  : unavailable
                    ? { reason: unavailable }
                    : workers.graph.error
                      ? { reason: 'memory_index_worker_failed' }
                      : graphJobs.failed
                        ? { reason: 'graph_index_failed' }
                        : {}),
              }
            : { reason: enabled ? graphReason : 'configured_off' }),
        },
        rerank: {
          configuredEnabled: rerankEnabled,
          effectiveEnabled: !!reranker,
          state: reranker ? 'ready' : rerankEnabled ? 'unavailable' : 'disabled',
          ...(reranker ? { model: reranker.model ?? 'jev' } : {}),
          ...(!reranker ? { reason: rerankReason } : {}),
        },
        jobs,
      };
      return result;
    },
    async setGraphEnabled(context, value) {
      check(context);
      const { enabled } = validate(graphSettingsSchema, value);
      await storage.setGraphEnabled(context.scope, enabled);
      if (enabled && graph) wakeWorker('graph', graph);
      return { enabled };
    },
    async retryGraph(context) {
      check(context);
      if (!(await graphEnabled(context))) return { queued: 0, reason: 'configured_off' };
      if (!graph) throw new ApplicationError('unavailable', graphReason);
      if (workers.graph.error)
        throw new ApplicationError('unavailable', 'memory_index_worker_failed');
      const unavailable = await options.graphAvailability?.(context, true);
      if (unavailable) return { queued: 0, reason: unavailable };
      const queued = await storage.retryFailedGraph(
        context.scope,
        graph.profile,
        config.graph.enabled,
      );
      if (queued) wakeWorker('graph', graph);
      return { queued };
    },
    async maintain(context) {
      check(context);
      if (!(await graphEnabled(context))) return { state: 'idle' };
      if (!graph) throw new ApplicationError('unavailable', graphReason);
      if (await options.graphAvailability?.(context)) return { state: 'idle' };
      if (stopped) throw new ApplicationError('unavailable', 'memory_store_closed');
      const key = agentKey(context.scope);
      const previous = maintenance.get(key);
      if (previous?.status.state === 'running') return previous.status;
      const status: MemoryMaintenanceStatus = {
        state: 'running',
        trigger: 'manual',
        startedAt: new Date().toISOString(),
      };
      const controller = new AbortController();
      const entry: {
        status: MemoryMaintenanceStatus;
        controller?: AbortController;
        work?: Promise<void>;
      } = { status, controller };
      maintenance.set(key, entry);
      entry.work = maintainMemoryGraph(
        { storage, graph, profile: graph.profile },
        context,
        controller.signal,
      ).then(
        (summary) => {
          entry.status = {
            ...status,
            state: 'succeeded',
            finishedAt: new Date().toISOString(),
            summary,
          };
        },
        (error: unknown) => {
          entry.status = {
            ...status,
            state: 'failed',
            finishedAt: new Date().toISOString(),
            reason:
              error instanceof ApplicationError && /^[a-z][a-z0-9_]{0,80}$/.test(error.message)
                ? error.message
                : 'memory_maintenance_failed',
          };
          options.onError?.(error);
        },
      );
      return status;
    },
    async maintenance(context) {
      check(context);
      return maintenance.get(agentKey(context.scope))?.status ?? { state: 'idle' };
    },
    close() {
      closePromise ??= (async () => {
        stopped = true;
        clearTimeout(budgetRetry);
        for (const entry of maintenance.values()) entry.controller?.abort();
        const closing = Promise.allSettled([
          Promise.resolve().then(() => embedding?.close()),
          Promise.resolve().then(() => options.graph?.close()),
          Promise.resolve().then(() => options.reranker?.close()),
        ]);
        const [drained] = await Promise.all([
          Promise.allSettled([workers.vector.work, workers.graph.work]),
          // Each recall reports its own error; shutdown only waits for its final authority reads.
          Promise.allSettled([...activeRecalls]),
          Promise.allSettled([...maintenance.values()].map((entry) => entry.work)),
        ]);
        const closed = await closing;
        const failed = [...closed, ...drained].find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failed) throw failed.reason;
      })();
      return closePromise;
    },
  };
}
