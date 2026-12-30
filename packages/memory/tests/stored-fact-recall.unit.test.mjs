import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationError } from '@hi-harness/contracts';
import { parseMemoryConfiguration } from '../dist/config.js';
import { rankFacts } from '../dist/graph-recall.js';
import { recallMemory } from '../dist/retrieval.js';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
const config = parseMemoryConfiguration({ graph: { enabled: true } }, '/tmp/example');
const content =
  'Rollout review: Lin owns the Atlas rollout and the rollback window stays at 30 minutes.';
const document = {
  type: 'experience',
  title: 'Atlas rollout review',
  content,
  format: 'markdown',
  source: { kind: 'generated', id: 'm1', occurredAt: '2026-12-01T10:00:00+08:00' },
  tags: [],
  chunking: { strategy: 'auto', maxChars: 1200, overlapChars: 120 },
};
const chunk = {
  chunkId: 'c1',
  content,
  sourceSpan: { start: 0, end: content.length },
  headingPath: [],
  searchText: content.toLowerCase(),
};
const quote = 'Lin owns the Atlas rollout';
const entity = (key, name, type, subtype) => ({ key, name, type, subtype, identity: 'strong' });
const fact = {
  memoryId: 'm1',
  revision: 1,
  document,
  chunk,
  fact: {
    factId: 'f1',
    chunkId: 'c1',
    statement: 'Lin is responsible for the Atlas rollout.',
    predicate: 'responsible_for',
    subject: entity('person:lin', 'Lin', 'ACTOR', 'person'),
    object: entity('project:atlas', 'Atlas', 'CONCEPT', 'project'),
    polarity: 'affirmed',
    status: 'current',
    causes: [],
    quotes: [
      {
        start: content.indexOf(quote),
        end: content.indexOf(quote) + quote.length,
        text: quote,
      },
    ],
  },
};

function storage() {
  return {
    keywordSearch: async () => [],
    vectorCandidates: async () => [],
    timeCandidates: async () => [],
    graphCandidates: async () => [fact],
    memoryLinks: async () => ({ entities: [], facts: [] }),
    get: async () => ({ status: 'active', revision: 1, createdAt: '2026-12-01T02:00:00Z' }),
  };
}

test('stored facts join hybrid recall without checking the extraction model', async () => {
  let checks = 0;
  const options = {
    storage: storage(),
    config,
    graphProfile: 'graph-v1',
    graphAvailability: async () => {
      checks += 1;
      return 'graph_model_availability_timeout';
    },
  };
  const stored = await recallMemory(options, context, {
    query: 'Who owns Atlas?',
    mode: 'hybrid',
    includeGraph: 'stored',
    rerank: false,
  });
  assert.equal(checks, 0);
  assert.equal(stored.channels.graph.state, 'used', JSON.stringify(stored.channels));
  assert.deepEqual(
    stored.items.map((item) => item.memoryId),
    ['m1'],
  );
  assert.ok(stored.items[0].matchedBy.includes('graph'));

  const checked = await recallMemory(options, context, {
    query: 'Who owns Atlas?',
    mode: 'hybrid',
    rerank: false,
  });
  assert.equal(checks, 1, 'an omitted flag still checks the extraction model');
  assert.equal(checked.channels.graph.state, 'unavailable');

  const skipped = await recallMemory(options, context, {
    query: 'Who owns Atlas?',
    mode: 'hybrid',
    includeGraph: false,
    rerank: false,
  });
  assert.equal(checks, 1);
  assert.equal(skipped.channels.graph.state, 'not_requested');
});

test('stored facts stay off when the graph is turned off for the account', async () => {
  const result = await recallMemory(
    { storage: storage(), config, graphUnavailableReason: 'configured_off' },
    context,
    { query: 'Who owns Atlas?', mode: 'hybrid', includeGraph: 'stored', rerank: false },
  );
  assert.notEqual(result.channels.graph.state, 'used');
  assert.deepEqual(result.items, []);
});

test('vector recall scores late segments up to the 30,000 segment ceiling', async () => {
  const result = await recallMemory(
    {
      config,
      storage: {
        ...storage(),
        vectorCandidates: async (_scope, _profile, _filter, limit, visit) => {
          const emit = (memoryId, vector) => visit({ ...fact, memoryId, vector });
          assert.equal(limit, 30_000);
          emit('winner', [0.1, 1]);
          for (let i = 0; i < limit - 3; i++) emit('other-' + i, [0.8, 0.6]);
          emit('winner', [1, 0]);
          emit('winner', [0.2, 1]);
          return [];
        },
      },
      embedding: { profile: 'test', embedQuery: async () => [1, 0] },
    },
    context,
    { query: 'Atlas', mode: 'vector', topK: 1, rerank: false },
  );
  assert.equal(result.items[0].memoryId, 'winner');
  assert.equal(result.channels.vector.state, 'used');
});

test('an overflowing scan contributes no partial vector votes to hybrid recall', async () => {
  const result = await recallMemory(
    {
      config,
      storage: {
        ...storage(),
        keywordSearch: async () => [fact],
        vectorCandidates: async (_scope, _profile, _filter, _limit, visit) => {
          visit({ ...fact, memoryId: 'partial', vector: [1, 0] });
          throw new ApplicationError('unavailable', 'vector_capacity_exceeded');
        },
      },
      embedding: { profile: 'test', embedQuery: async () => [1, 0] },
    },
    context,
    { query: 'Atlas', mode: 'hybrid', includeGraph: false, rerank: false },
  );
  assert.equal(result.channels.vector.reason, 'vector_capacity_exceeded');
  assert.deepEqual(
    result.items.map((item) => item.memoryId),
    ['m1'],
  );
});

test('recallMemory forwards now, timeWindow and candidate timestamps to reranker.assess', async () => {
  let received;
  const result = await recallMemory(
    {
      storage: storage(),
      config,
      graphProfile: 'graph-v1',
      rerankEnabled: true,
      reranker: {
        profile: 'test-rerank',
        async assess(_ctx, input) {
          received = input;
          return input.candidates.map((c) => ({ id: c.id, confidence: 0.9 }));
        },
        async select(_ctx, input) {
          return input.candidates.map((c) => c.id);
        },
        async close() {},
      },
    },
    context,
    {
      query: 'Who owned Atlas last week?',
      mode: 'hybrid',
      includeGraph: 'stored',
      now: '2026-12-08T10:00:00+08:00',
    },
  );
  assert.equal(result.rerank.state, 'used');
  assert.equal(received.now, '2026-12-08T10:00:00+08:00');
  assert.deepEqual(received.timeWindow, { from: '2026-11-30', to: '2026-12-07' });
  assert.equal(received.candidates[0].snippets[0].occurredAt, '2026-12-01T10:00:00+08:00');
});

test('recallMemory skips age decay when a model reranker is configured and applies bounded decay without one', async () => {
  let trace;
  const result = await recallMemory(
    {
      storage: storage(),
      config,
      graphProfile: 'graph-v1',
      rerankEnabled: true,
      onRecallTrace(event) {
        trace = event;
      },
      reranker: {
        profile: 'test-rerank',
        async assess(_ctx, input) {
          return input.candidates.map((c) => ({ id: c.id, confidence: 0.95 }));
        },
        async select(_ctx, input) {
          return input.candidates.map((c) => c.id);
        },
        async close() {},
      },
    },
    context,
    {
      query: 'Who owns Atlas?',
      mode: 'hybrid',
      includeGraph: 'stored',
      now: '2027-06-01T10:00:00+08:00',
    },
  );
  assert.equal(result.rerank.state, 'used');
  assert.equal(
    trace.candidatesBeforeTopK[0].ageWeight,
    1,
    'configured reranker disables heuristic age decay',
  );

  let noRerankTrace;
  await recallMemory(
    {
      storage: storage(),
      config,
      graphProfile: 'graph-v1',
      rerankEnabled: false,
      onRecallTrace(event) {
        noRerankTrace = event;
      },
    },
    context,
    {
      query: 'Who owns Atlas?',
      mode: 'hybrid',
      includeGraph: 'stored',
      rerank: false,
      now: '2027-06-01T10:00:00+08:00',
    },
  );
  const w = noRerankTrace.candidatesBeforeTopK[0].ageWeight;
  assert.ok(
    w >= 0.85 && w < 0.86,
    `without reranker, ageWeight should stay bounded near 0.85, got ${w}`,
  );
});

function rankedFacts(query, entries, options = {}) {
  return rankFacts({
    query,
    analysis: {},
    minKeywordCoverage: 0,
    minVectorScore: 0,
    maxHops: 1,
    ...options,
    facts: entries.map(([statement, vector, status = 'current', causes = []], i) => ({
      ...fact,
      fact: {
        ...fact.fact,
        subject: entity('strong:ACTOR:lin', 'Lin', 'ACTOR', 'person'),
        object: entity('strong:CONCEPT:atlas', 'Atlas', 'CONCEPT', 'project'),
        factId: String(i),
        causes,
        status,
        statement,
        vector,
        quotes: [{ start: 0, end: statement.length, text: statement }],
      },
      document: { ...document, content: statement },
      chunk: { ...chunk, content: statement, sourceSpan: { start: 0, end: statement.length } },
    })),
  }).paths.map((path) => ({
    ids: path.hits.map((hit) => hit.fact.factId),
    statement: path.hits[0].fact.statement,
    hops: path.hits.length,
    score: path.score,
  }));
}

test('graph lexical ranking favors a rare term over several ubiquitous words', () => {
  const entries = [['one for'], ['one for'], ['one for'], ['one for'], ['aquarium']];
  assert.equal(rankedFacts('one for aquarium', entries)[0].statement, 'aquarium');
  assert.deepEqual(rankedFacts('one for aquarium', entries, { minKeywordCoverage: 1 }), []);
});

test('graph lexical ranking counts occurrences and normalizes fact length', () => {
  assert.equal(rankedFacts('coral', [['coral reef'], ['coral coral']])[0].statement, 'coral coral');
  assert.equal(rankedFacts('coral', [['coral in the reef'], ['coral']])[0].statement, 'coral');
});

test('graph fusion adds votes without pinning either channel leader', () => {
  const ranked = rankedFacts(
    'aquarium',
    [
      ['aquarium', undefined],
      ['fish tank', [1, 0]],
      ['reef', [1, 1]],
      ['aquarium supplies', [1, 2]],
    ],
    { queryVectors: [[1, 0]] },
  );
  assert.deepEqual(Object.fromEntries(ranked.map(({ statement, score }) => [statement, score])), {
    aquarium: 1 / 11,
    'fish tank': 1 / 11,
    reef: 1 / 12,
    'aquarium supplies': 1 / 12 + 1 / 13,
  });
  assert.equal(ranked[0].statement, 'aquarium supplies');
});

test('graph expansion starts from the union of independently bounded rankings', () => {
  const entries = [
    ...Array.from({ length: 9 }, (_, i) => ['aquarium ' + i]),
    ['fish tank', [1, 0]],
    ['reef', [1, 1], 'current', ['8']],
  ];
  const options = { queryVectors: [[1, 0]] };
  const direct = rankedFacts('aquarium', entries, options);
  assert.equal(direct.length, 10);
  assert.ok(!direct.some((r) => r.statement === 'aquarium 8'));
  assert.ok(direct.some((r) => r.statement === 'reef'));
  const paths = rankedFacts('aquarium', entries, { ...options, maxHops: 2 });
  assert.equal(paths.length, 12);
  assert.ok(paths.some((r) => r.statement === 'reef' && r.hops === 1));
  assert.equal(paths.find((r) => r.hops === 2).statement, 'reef');
});

test('a hit outside one channel window only gets the other channel vote', () => {
  const entries = [
    ...Array.from({ length: 8 }, (_, i) => ['aquarium ' + i]),
    ['aquarium 8', [1, 0]],
  ];
  const paths = rankedFacts('aquarium', entries, { queryVectors: [[1, 0]] });
  assert.equal(paths.length, 9);
  assert.equal(paths.find((r) => r.statement === 'aquarium 8').score, 1 / 11);
});

test('smoothed ranking keeps current runners-up ahead of discounted or indirect matches', () => {
  const options = { queryVectors: [[1, 0]] };
  for (const status of ['superseded', 'cancelled']) {
    const entries = [
      ['old', [1, 0], status],
      ['new', [1, 1]],
    ];
    assert.equal(rankedFacts('change', entries, options)[0].statement, 'new');
    assert.equal(
      rankedFacts('change', entries, { ...options, analysis: { history: true } })[0].statement,
      'old',
    );
  }
  const paths = rankedFacts(
    'change',
    [
      ['first', [1, 0]],
      ['second', [1, 1]],
    ],
    { ...options, maxHops: 2 },
  );
  assert.deepEqual(
    paths.map((r) => r.hops),
    [1, 1, 2],
  );
});

test('conversation recall exposes verified graph evidence before the full chunk budget cutoff', async () => {
  const long = quote + ' ' + 'notes '.repeat(120);
  const hit = {
    ...fact,
    document: { ...document, content: long },
    chunk: { ...chunk, content: long, sourceSpan: { start: 0, end: long.length } },
    fact: { ...fact.fact, quotes: [{ text: quote, start: 0, end: quote.length }] },
  };
  let evidence;
  const result = await recallMemory(
    {
      config,
      storage: { ...storage(), graphCandidates: async () => [hit] },
      graphProfile: 'graph-v1',
      onGraphEvidence(value) {
        evidence = value;
      },
    },
    context,
    {
      query: 'Who owns Atlas?',
      mode: 'hybrid',
      includeGraph: 'stored',
      rerank: false,
      maxContentChars: 256,
    },
  );
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.evidenceGroups, []);
  assert.equal(evidence.groups[0].evidence[0].statement, hit.fact.statement);
  assert.deepEqual(evidence.groups[0].evidence[0].quotes, hit.fact.quotes);
  assert.equal(evidence.sources[0].content, long);
});

test('dense graph expansion preserves direct matches and reaches the next relevant fact', () => {
  const entries = Array.from({ length: 15 }, (_, i) => [`note ${i}`, [1, i]]);
  const options = { queryVectors: [[1, 0]] };
  const direct = rankedFacts('unmatched', entries, options);
  const expanded = rankedFacts('unmatched', entries, { ...options, maxHops: 2 });
  assert.equal(direct.length, 8);
  assert.equal(expanded.length, 12);
  assert.deepEqual(expanded.slice(0, 8), direct);
  assert.deepEqual(
    expanded.slice(8).map(({ ids }) => ids[1]),
    ['8', '9', '10', '11'],
  );
});

test('a relation can bring in a fact without a query match even in a dense cluster', () => {
  const entries = Array.from({ length: 8 }, () => ['match']);
  entries.push(['unrelated']);
  const paths = rankedFacts('match', entries, { maxHops: 2 });
  assert.equal(paths[8].ids[1], '8');
});

test('a neighbour contributes through its complete path without boosting a separate keyword hit', async () => {
  const related = {
    ...fact,
    memoryId: 'm2',
    chunk: { ...chunk, chunkId: 'c2' },
    fact: {
      ...fact.fact,
      factId: 'f2',
      chunkId: 'c2',
      statement: 'Lin plans the handoff.',
      object: entity('project:b', 'Beta', 'CONCEPT', 'project'),
    },
  };
  const store = {
    ...storage(),
    keywordSearch: async () => [related, fact],
    graphCandidates: async () => [fact, related],
  };
  const run = (includeGraph) =>
    recallMemory({ storage: store, config, graphProfile: 'graph-v1' }, context, {
      query: 'Atlas',
      mode: 'hybrid',
      includeGraph,
      rerank: false,
      now: '2026-12-01T11:00:00+08:00',
    });
  const without = await run(false);
  const withGraph = await run('stored');
  assert.ok(withGraph.evidenceGroups.some((group) => group.hops === 2));
  assert.equal(
    withGraph.items.find((i) => i.memoryId === 'm2').rankScore,
    without.items[0].rankScore,
  );
});

test('an equally scored chunk pair keeps the causal path ahead of an entity association', async () => {
  const neighbour = (n) => ({
    ...fact,
    memoryId: 'm' + n,
    chunk: { ...chunk, chunkId: 'c' + n },
    fact: {
      ...fact.fact,
      factId: 'f' + n,
      chunkId: 'c' + n,
      statement: 'Lin plans the handoff.',
      object: entity('strong:CONCEPT:beta', 'Beta', 'CONCEPT', 'project'),
    },
  });
  const root = { ...fact, fact: { ...fact.fact, causes: ['f3'] } };
  const store = { ...storage(), graphCandidates: async () => [root, neighbour(3), neighbour(4)] };
  const result = await recallMemory({ storage: store, config, graphProfile: 'graph-v1' }, context, {
    query: 'Atlas',
    mode: 'graph',
    topK: 2,
    rerank: false,
  });
  assert.deepEqual(
    result.items.map((i) => i.memoryId),
    ['m1', 'm3'],
  );
  assert.equal(result.evidenceGroups.find((g) => g.hops === 2).links[0].type, 'causal');
});

test('vector similarity alone can nominate an origin but cannot connect unrelated memories', () => {
  const origin = { ...fact, fact: { ...fact.fact, vector: [1, 0] } };
  const other = {
    ...fact,
    memoryId: 'm2',
    fact: {
      ...fact.fact,
      factId: 'other',
      vector: [1, 0],
      statement: 'Marina likes video templates.',
      subject: entity('strong:ACTOR:marina', 'Marina', 'ACTOR', 'person'),
      object: entity('strong:CONCEPT:video', 'Video', 'CONCEPT', 'project'),
    },
  };
  const rank = (hit, queryVectors) =>
    rankFacts({
      query: 'Atlas',
      analysis: {},
      minKeywordCoverage: 0,
      minVectorScore: 0,
      maxHops: 2,
      queryVectors,
      facts: [origin, hit],
    }).paths;
  assert.deepEqual(
    rank(other).map((p) => p.group.hops),
    [1],
  );
  assert.deepEqual(
    rank(other, [[1, 0]]).map((p) => p.group.hops),
    [1, 1],
  );
  assert.equal(rank({ ...other, memoryId: origin.memoryId })[1].group.links[0].type, 'semantic');
  assert.equal(
    rank({ ...other, fact: { ...other.fact, subject: origin.fact.subject } })[1].group.links[0]
      .type,
    'entity',
  );
  assert.equal(
    rank({ ...other, fact: { ...other.fact, causes: ['f1'] } })[1].group.links[0].type,
    'causal',
  );
});

test('direct matches across sources retain their grounded link in a dense cluster', () => {
  const entries = Array.from({ length: 10 }, (_, i) => ({
    ...fact,
    memoryId: i === 1 ? 'remote' : 'home',
    fact: {
      ...fact.fact,
      factId: 'fact' + i,
      statement: i < 2 ? 'handoff' : 'notes',
      subject: entity('strong:ACTOR:lin', 'Lin', 'ACTOR', 'person'),
      object: entity('strong:CONCEPT:atlas', 'Atlas', 'CONCEPT', 'project'),
    },
  }));
  const { paths } = rankFacts({
    query: 'handoff',
    analysis: {},
    minKeywordCoverage: 0,
    minVectorScore: 0,
    maxHops: 2,
    facts: entries,
  });
  assert.deepEqual(
    paths.slice(0, 2).map((p) => p.group.hops),
    [1, 1],
  );
  assert.deepEqual(new Set(paths[2].hits.map((h) => h.memoryId)), new Set(['home', 'remote']));
  assert.equal(paths[2].group.links[0].type, 'entity');
});
