import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openSqliteStorage } from '@hi-harness/storage-sqlite';
import {
  parseMemoryConfiguration,
  createMemoryService,
  createGraphExtractor,
} from '@hi-harness/memory';
import {
  createCodexMemoryModel,
  createMemoryGenerationProjection,
  createMemoryService as createOrganizer,
} from '@hi-harness/memory/generation';
// Pin the same internal Runtime context compiler as the V1 experiment.
import { compileMemoryInjection } from '../../../../apps/runtime-service/dist/bootstrap/memory/memory-context.js';
import {
  here,
  dir,
  tier,
  stream,
  questions,
  save,
  encoder,
  embeddingConfig,
  model,
  complete,
} from './common.mjs';

assert.equal(process.env.CELL, 'hh-' + tier);
const root = join(dir, 'store-' + tier);
mkdirSync(root);
const userFile = join(root, 'USER.md');
const ctx = {
  scope: { tenantId: 'eval-aligned', accountId: 'eval', agentId: 'eval' },
  principalId: 'eval-aligned',
  requestId: 'eval',
  traceId: 'eval',
};
async function assess(query, items) {
  if (!items.length) return [];
  const candidates = items.map(({ content }, i) => ({ id: String(i), content }));
  const raw = await complete('relevance', { query, candidates });
  const { assessments } = JSON.parse(raw.match(/\{[\s\S]*\}/u)?.[0] ?? raw);
  assert.deepEqual(
    assessments.map((x) => x.id).sort(),
    candidates.map((x) => x.id),
  );
  return candidates.map(({ id }) => {
    const score = assessments.find((x) => x.id === id).confidence;
    assert(Number.isFinite(score) && score >= 0 && score <= 1);
    return score;
  });
}
async function drain(store) {
  const deadline = Date.now() + 3600000;
  for (;;) {
    const s = await store.status(ctx);
    if (
      s.jobs.failed ||
      s.graph.skippedJobs ||
      s.graph.state === 'unavailable' ||
      Date.now() > deadline
    )
      throw Error('index incomplete ' + JSON.stringify(s));
    if (!s.jobs.pending && !s.jobs.processing) {
      assert(
        s.graph.effectiveEnabled && s.graph.state === 'ready' && s.embedding.state === 'ready',
      );
      return s;
    }
    await delay(500);
  }
}

async function run(db, store) {
  let now = Date.parse(stream[0].timestamp);
  const batch = { 30: 10, 200: 20, 1000: 25 }[tier];
  const writer = createCodexMemoryModel({
    command: join(here, 'inference.py'),
    model,
    contextWindow: 128000,
    timeoutMs: 600000,
  });
  const projection = createMemoryGenerationProjection(db, store);
  const gen = createOrganizer(db, writer, {
    userFile,
    recallProjection: projection,
    preRecallMode: 'hybrid',
    preRecallLimit: 12,
    now: () => now,
  });
  const start = performance.now();
  let status;
  for (let i = 0; i < stream.length; i += batch) {
    const rows = stream.slice(i, i + batch);
    const timestamp = rows.at(-1).timestamp;
    now = Date.parse(timestamp);
    const messages = rows.map((r) => ({
      sourceId: 'turn_' + r.turn_id,
      sourceTime: r.timestamp,
      receivedAt: r.timestamp,
      timezone: 'Asia/Shanghai',
      role: r.role,
      origin: 'session',
      preferenceEligible: true,
      text: '[' + r.timestamp + '] [chat / user] ' + r.text,
    }));
    const context = { ...ctx, requestId: 'write-' + i, traceId: 'write-' + i };
    await gen.generate(context, {
      environment: {
        now: timestamp,
        timezone: 'Asia/Shanghai',
        user: 'Software and infrastructure engineer.',
        goals: [],
      },
      events: [],
      sessions: [{ conversationId: 'workplace-snr-stream', messages }],
    });
    await projection.flush(context);
    status = await drain(store);
    console.log('HH batch', i + rows.length, 'graph documents', status.graph.readyDocuments);
  }
  const ms = Math.round(performance.now() - start);
  const visible = await store.graph(ctx, { limit: 200 });
  assert(visible.enabled && status.graph.readyDocuments > 0, 'graph was not built');
  let active = 0,
    cursor;
  do {
    const page = await store.list(ctx, { limit: 100, ...(cursor ? { cursor } : {}) });
    active += page.items.length;
    cursor = page.nextCursor;
  } while (cursor);
  const profile = existsSync(userFile)
    ? (readFileSync(userFile, 'utf8')
        .match(/<!-- hh-memory:start -->([\s\S]*?)<!-- hh-memory:end -->/u)?.[1]
        .trim() ?? '')
    : '';
  const resident = (await projection.residentMemorySnapshot(ctx))?.ids ?? [];
  const build = {
    ms,
    active,
    profile,
    resident: resident.length,
    readyDocuments: status.graph.readyDocuments,
    visibleFacts: visible.facts.length,
    hasMore: visible.hasMore,
    failed: status.graph.failedJobs,
    skipped: status.graph.skippedJobs,
  };
  const recall = [];
  for (const query of questions) {
    const tick = performance.now();
    const found = await store.recall(ctx, {
      query,
      mode: 'hybrid',
      includeGraph: 'stored',
      rerank: false,
      topK: Math.min(50, 5 + resident.length),
      maxContentChars: Math.min(20000, 4000 + resident.length * 400),
      now: stream.at(-1).timestamp,
    });
    assert(
      !found.partial &&
        found.channels.vector.state === 'used' &&
        found.channels.keyword.state === 'used' &&
        found.channels.graph.state === 'used',
      JSON.stringify(found.channels),
    );
    const items = (
      await projection.filterForConversation(
        ctx,
        found.items,
        { conversationId: 'workplace-snr-stream', goalId: null },
        { excludeResidentUserProfile: Boolean(profile) },
      )
    ).slice(0, 5);
    const searchMs = performance.now() - tick;
    const scores = await assess(query, items);
    const scored = items.map((it, i) => ({
      memoryId: it.memoryId,
      title: it.title,
      content: it.content,
      occurredAt: (it.source.factOccurredAt ?? it.source.occurredAt)?.slice(0, 10),
      confidence: scores[i],
    }));
    const injected = await compileMemoryInjection(ctx, {
      query,
      now: stream.at(-1).timestamp,
      recalls: [{ source: 'pa', partial: false, items: scored }],
      ...(profile ? { excludeMemoryIds: new Set(resident) } : {}),
      useLocalRrfFallback: false,
    });
    const kept = injected.recalledMemories.length
      ? JSON.parse(
          injected.text.slice(injected.text.indexOf('{'), injected.text.lastIndexOf('}') + 1),
        ).items
      : [];
    const context = [
      profile ? '[USER.md 常驻用户画像（仅在当前问题适用时遵循）]\n' + profile : '',
      kept.length
        ? (profile ? '[召回记忆（已与 USER.md 去重）]\n' : '') +
          kept.map((x, i) => '[' + (i + 1) + '] ' + x.content).join('\n')
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    recall.push({
      context,
      count: kept.length,
      ms: Math.round(performance.now() - tick),
      searchMs: Math.round(searchMs * 100) / 100,
      channels: found.channels,
      candidates: scored.map(({ title, content, confidence }) => ({ title, content, confidence })),
    });
    console.log('HH query', recall.length, items.length, kept.length);
  }
  save({ engine: 'hh', tier, build, recall });
}

const db = await openSqliteStorage({ dataRoot: root });
let store;
try {
  const config = parseMemoryConfiguration(
    {
      enabled: true,
      embedding: embeddingConfig,
      retrieval: {
        candidateMultiplier: 3,
        maxCandidatesPerChannel: 150,
        maxChunksPerMemory: 3,
        noiseFilter: true,
      },
    },
    root,
    {},
  );
  assert(config.graph.enabled && config.graph.maxHops === 2);
  // Apply the single V1 relevance decision after conversation filtering.
  config.rerank = { enabled: false, maxCandidates: 40, maxContentChars: 12000 };
  const graph = createGraphExtractor(config.graph.llm, {
    complete: (_, req) => complete('graph', req.prompt, req.signal),
  });
  store = await createMemoryService({
    storage: db.memory.documents,
    config,
    embedding: await encoder(),
    graph,
  });
  await run(db, store);
} finally {
  await store?.close();
  await db.close();
}
