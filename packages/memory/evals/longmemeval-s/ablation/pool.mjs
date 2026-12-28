import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createSqliteMemoryReader } from '../../../../sqlite-store-shared/dist/index.js';
import { createEmbeddingProvider, parseMemoryConfiguration } from '../../../dist/index.js';
import { applyGroundedGraphLinks } from '../../../dist/links.js';
import { analyzeQuery } from '../../../dist/time.js';
import { OUT, STORES, MODEL_DIR, save, cases, date, hash, read } from './common.mjs';
import { prepare } from './prepare.mjs';
const dir = prepare();
const { recallMemory } = await import(join(dir, 'retrieval.js'));
const { rankFacts } = await import(join(dir, 'graph-recall.js'));
const cfg = {
  provider: 'local-onnx',
  model: 'Xenova/multilingual-e5-small',
  artifactPath: MODEL_DIR,
  dtype: 'q8',
  dimensions: 384,
};
const embed = await createEmbeddingProvider(cfg);
const config = parseMemoryConfiguration(
  { enabled: true, graph: { enabled: true, maxHops: 2 }, retrieval: { disableAgeWeight: true } },
  OUT,
);
config.embedding = cfg;
const key = (c) =>
  c.parts
    .map((s) => s.key)
    .sort()
    .join('/');
function union(regular, graph, reserveHints) {
  const seen = new Set(),
    out = [];
  let used = 0;
  function take(list, n, budget) {
    let count = 0,
      chars = 0;
    for (const c of list) {
      const size =
        c.parts.reduce((a, p) => a + p.content.length, 0) +
        (reserveHints ? (c.hint?.length ?? 0) : 0);
      if (count >= n || out.length >= 40) break;
      if (seen.has(key(c)) || size + chars > budget || size + used > 24000) continue;
      seen.add(key(c));
      out.push(c);
      count++;
      chars += size;
      used += size;
    }
  }
  take(graph, 10, 6000);
  take(regular, 30, 18000);
  take(regular, 40, 24000);
  take(graph, 10 - out.filter((c) => c.hint).length, 24000);
  return out;
}
async function run(q, raw) {
  const id = q.question_id;
  const db = new DatabaseSync(join(STORES, id + '_gen.sqlite'), { readOnly: true });
  db.exec('PRAGMA temp_store=MEMORY');
  try {
    let storage = createSqliteMemoryReader(db);
    storage.get = storage.getDocument;
    storage.chunks = storage.getChunks;
    const d = db
      .prepare(
        'select tenant,account,agent,graph_profile,vector_profile from memory_documents where graph_profile is not null limit 1',
      )
      .get();
    if (embed.profile !== d.vector_profile) throw Error('Embedding mismatch');
    let scope = { tenantId: d.tenant, accountId: d.account, agentId: d.agent };
    let ctx = { scope, principalId: 'eval', requestId: 'eval', traceId: 'eval' };
    const docs = new Map(
      db
        .prepare("select id,document from memory_documents where status='active'")
        .all()
        .map((r) => [r.id, JSON.parse(r.document)]),
    );
    const query = q.question,
      now = date(q.question_date);
    const t = performance.now(),
      vectors = await embed.embedQuerySegments(query, ctx),
      embedMs = performance.now() - t;
    const part = (mid, content) => ({
      mid,
      cid: docs.get(mid).source.conversationId,
      when: docs.get(mid).source.occurredAt,
      content,
      key: hash(mid + '\n' + content),
    });
    const pools = {},
      times = {};
    async function capture(arm, mode, withGraph = false) {
      const start = performance.now();
      let pool = [];
      const reranker = {
        assess: async (_, input) => {
          pool = input.candidates.map((c) => ({
            parts: c.snippets.map((s) => part(s.memoryId, s.content)),
          }));
          return [];
        },
      };
      const res = await recallMemory(
        {
          storage,
          config,
          embedding: { ...embed, embedQuerySegments: async () => vectors },
          graphProfile: d.graph_profile,
          rerankEnabled: true,
          reranker,
        },
        ctx,
        {
          query,
          mode,
          ...(mode === 'hybrid' ? { includeGraph: withGraph ? 'stored' : false } : {}),
          now,
          rerank: true,
          topK: 20,
          maxContentChars: 12000,
        },
      );
      if (
        res.rerank.state !== 'used' ||
        Object.values(res.channels).some((v) => v.state === 'failed')
      )
        throw Error(JSON.stringify(res.channels));
      times[arm] = performance.now() - start + embedMs;
      pools[arm] = pool;
    }
    async function graph(facts, regular, arm) {
      const start = performance.now();
      const paths = rankFacts({
        query,
        analysis: analyzeQuery(query, { now }),
        facts,
        queryVectors: vectors,
        minKeywordCoverage: 0,
        minVectorScore: 0,
        maxHops: 2,
      }).paths;
      const graph = paths.map((path) => ({
        parts: [
          ...new Map(
            path.hits.map((h) => [
              h.memoryId + '\n' + h.chunk.chunkId,
              part(h.memoryId, h.chunk.content),
            ]),
          ).values(),
        ],
        hint: JSON.stringify({
          facts: path.group.evidence.map((f) => f.statement),
          links: path.group.links.map((l) => l.type),
        }),
      }));
      // In the factorial experiment allow one expanded group to compete before the 6k budget fills.
      if (raw) {
        const j = graph.findIndex((c) => c.parts.length > 1);
        if (j > 2) graph.splice(2, 0, ...graph.splice(j, 1));
      }
      pools[arm] = union(pools[regular], graph, !raw);
      times[arm] = times[regular] + performance.now() - start;
    }
    if (!raw) {
      await capture('A', 'vector');
      await capture('B', 'hybrid');
      await capture('C', 'hybrid', true);
      const start = performance.now();
      const facts = applyGroundedGraphLinks(
        await storage.graphCandidates(scope, d.graph_profile, {}, 5000),
        await storage.memoryLinks(scope, d.graph_profile),
      );
      await graph(facts, 'B', 'D');
      times.D = times.B + performance.now() - start;
      pools.E = pools.D;
      times.E = times.D;
    } else {
      const loadStart = performance.now();
      const rawRows = read(join(OUT, id + '-facts.json'));
      const facts = rawRows.map(({ memoryId, chunk, fact, revision }) => ({
        memoryId,
        revision,
        chunk,
        fact,
        document: docs.get(memoryId),
      }));
      const loadMs = performance.now() - loadStart;
      await capture('M', 'hybrid');
      await graph(facts, 'M', 'MG');
      times.MG += loadMs;
      // Use a physically separate raw store so generated documents cannot affect FTS statistics.
      const original = new DatabaseSync(join(process.env.RAW_STORES, id + '_arm4.sqlite'), {
        readOnly: true,
      });
      try {
        original.exec('PRAGMA temp_store=MEMORY');
        const base = original
          .prepare('select tenant,account,agent,vector_profile from memory_documents limit 1')
          .get();
        if (base.vector_profile !== embed.profile) throw Error('Raw embedding mismatch');
        const originals = original
          .prepare("select id,document from memory_documents where status='active'")
          .all();
        if (originals.length !== [...docs.keys()].filter((k) => k.startsWith('sess_')).length)
          throw Error('Source count mismatch');
        for (const r of originals) {
          const x = JSON.parse(r.document),
            y = docs.get(r.id);
          if (x.content !== y.content || x.source.conversationId !== y.source.conversationId)
            throw Error('Raw documents differ');
        }
        storage = createSqliteMemoryReader(original);
        storage.get = storage.getDocument;
        storage.chunks = storage.getChunks;
        scope = { tenantId: base.tenant, accountId: base.account, agentId: base.agent };
        ctx = { ...ctx, scope };
        await capture('R', 'hybrid');
        await graph(facts, 'R', 'G');
        times.G += loadMs;
      } finally {
        original.close();
      }
    }
    save(join(OUT, id + (raw ? '-factor' : '-route') + '.json'), { pools, times, embedMs });
    console.log(
      id,
      Object.fromEntries(
        Object.entries(pools).map(([k, v]) => [k, [v.length, v.filter((c) => c.hint).length]]),
      ),
    );
  } finally {
    db.close();
  }
}
try {
  for (const q of cases()) {
    if (process.argv.includes('--resume') && existsSync(join(OUT, q.question_id + '-factor.json')))
      continue;
    if (process.argv.includes('--ready') && !existsSync(join(OUT, q.question_id + '-facts.json')))
      continue;
    await run(q, process.argv.includes('--factor'));
  }
} finally {
  await embed.close();
}
