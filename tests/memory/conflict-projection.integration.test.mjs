import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createGraphExtractor,
  createMemoryService as openStore,
  parseMemoryConfiguration,
} from '@hi-harness/memory';
import {
  createMemoryGenerationProjection,
  createMemoryService,
  generatedMemoryIdPrefix,
} from '@hi-harness/memory/generation';
import { openSqliteStorage } from '@hi-harness/storage-sqlite';
import { testDirectory } from '../support/test-directory.mjs';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'pets',
  traceId: 'pets',
};

const actor = {
  id: 'user',
  name: 'Alex',
  identifier: 'alex@example.test',
  type: 'ACTOR',
  subtype: 'person',
};
const animal = (name, polarity, quote, summary, condition) => ({
  name,
  polarity,
  condition,
  quote,
  statement: 'Alex[alex@example.test] ' + summary,
});
const cats = animal('cats', 'affirmed', 'I like cats.', 'likes cats.');
const dogs = animal('dogs', 'affirmed', 'I like dogs.', 'likes dogs.');
const snakes = animal('snakes', 'negated', 'I dislike snakes.', 'dislikes snakes.');
const rodents = animal('rodents', 'negated', 'I dislike rodents.', 'dislikes rodents.');
const admire = animal('snakes', 'affirmed', 'I now appreciate snakes.', 'now appreciates snakes.');
const avoidCats = animal('cats', 'negated', 'I now dislike cats.', 'now dislikes cats.');
const avoidDogs = animal('dogs', 'negated', 'I now dislike dogs.', 'now dislikes dogs.');
const pets = animal(
  'snakes',
  'negated',
  'I dislike snakes as pets.',
  'dislikes snakes as pets.',
  'as pets',
);
const wild = animal(
  'snakes',
  'affirmed',
  'I appreciate snakes in nature.',
  'appreciates snakes in nature.',
  'in nature',
);
const initial = [cats, dogs, snakes, rodents];

// Supply only the model answer for statements actually present in the projected body.
// The production extractor grounds the ranges, binds the actor and generates the fact IDs.
async function complete(_ctx, { prompt }) {
  if (!prompt.includes('"sourceLines"')) return '{"decisions":[]}';
  const { sourceLines } = JSON.parse(prompt.trim().split('\n').at(-1));
  const entities = [actor],
    facts = [];
  for (const { name, statement, polarity, condition } of [
    ...initial,
    admire,
    avoidCats,
    avoidDogs,
    pets,
    wild,
  ]) {
    const line = sourceLines.find(([, text]) => text.includes(statement));
    if (!line) continue;
    entities.push({ id: name, name, type: 'CONCEPT', subtype: 'pet' });
    facts.push({
      subject: actor.id,
      predicate: 'prefers',
      object: name,
      statement,
      polarity,
      condition,
      status: 'current',
      evidenceRanges: [[line[0], line[0]]],
    });
  }
  return JSON.stringify({ entities, facts });
}

async function setup(t, factUpdate) {
  const dataRoot = await testDirectory('hh-pet-edges-');
  const storage = await openSqliteStorage({ dataRoot });
  const config = parseMemoryConfiguration(
    { graph: { maxHops: 1, llm: { provider: 'model-settings', maxOutputTokens: 1024 } } },
    dataRoot,
  );
  const store = await openStore({
    storage: storage.memory.documents,
    config,
    graph: createGraphExtractor(config.graph.llm, { complete }),
    // Orthogonal vectors leave recall dependent on actual entity and lexical matches.
    embedding: {
      provider: 'local-onnx',
      model: 'fixture',
      dimensions: 2,
      profile: 'pet-edges',
      async embedQuery() {
        return [0, 1];
      },
      async embedDocuments(chunks) {
        return chunks.map(({ chunkId }) => ({ chunkId, vector: [1, 0] }));
      },
      async embedPassages(texts) {
        return texts.map(() => [1, 0]);
      },
      async close() {},
    },
  });
  t.after(async () => {
    await store.close();
    await storage.close();
  });
  let operation, proposal, keep;
  const calls = [];
  const service = createMemoryService(
    storage,
    {
      model: 'fixture',
      contextWindow: 128000,
      async generate(_, request) {
        if (!request.factUpdate) return { output: [operation] };
        if (!request.factUpdate.proposal) {
          calls.push('propose');
          return {
            output: {
              facts: proposal,
            },
          };
        }
        calls.push('verify');
        return { output: { keep } };
      },
    },
    {
      preserveConflictPreferences: factUpdate,
      preRecallMode: 'keyword',
      recallProjection: createMemoryGenerationProjection(storage, store),
    },
  );

  async function write(turn, claims, candidates, votes) {
    const now = '2026-04-0' + turn + 'T12:00:00Z';
    const sourceId = 'm' + turn;
    const text = claims.map((c) => c.quote).join(' ');
    proposal = candidates?.map(({ statement, quote }) => ({
      fact: statement,
      support: statement,
      quote,
      sourceId: 'm1',
    }));
    keep = votes;
    operation = {
      type: 'add',
      memory_type: 'user',
      title: 'Animals',
      description: 'Animal preferences',
      content: claims.map((c) => c.statement).join(' '),
      confidence: 0.9,
      global: false,
      occur_date: null,
      valid_to: null,
      update_time: now.slice(0, 10) + ' 12:00:00',
      evidence: [{ sourceId, quote: text }],
      target: candidates ? [{ type: 'conflict', memory_path: 'M1', global: false }] : [],
    };
    const message = {
      sourceId,
      text,
      role: 'user',
      origin: 'session',
      preferenceEligible: true,
      sourceTime: now,
      receivedAt: now,
      timezone: 'UTC',
    };
    await service.generate(context, {
      environment: { now, timezone: 'UTC', user: 'Alex', goals: [] },
      sessions: [{ conversationId: 'session-' + turn, messages: [message] }],
      events: [],
    });
    const [saved] = await service.bySource(context, sourceId);
    assert(saved);
    for (let i = 0; i < 250; i++) {
      const { items } = await store.list(context, {});
      if (items.length && items.every((item) => item.index.graph.state === 'ready'))
        return generatedMemoryIdPrefix + saved.memoryId;
      assert(!items.some((item) => item.index.graph.state === 'failed'), 'graph extraction failed');
      await delay(20);
    }
    assert.fail('timed out waiting for graph publication');
  }

  async function checkGraph(expected) {
    const { nodes, edges, facts } = await store.graph(context, {});
    assert.equal(edges.length, expected.length);
    assert.equal(new Set(edges.map((e) => e.from)).size, 1);
    const rows = edges.map((edge) => {
      const fact = facts.find((f) => f.factId === edge.factId);
      assert.equal(edge.predicate, 'prefers');
      assert.equal(fact.status, 'current');
      assert.equal(nodes.find((n) => n.id === edge.from).type, 'ACTOR');
      assert.equal(nodes.find((n) => n.id === edge.to).name, fact.object.name);
      assert(fact.quotes.some((q) => q.text.includes(fact.statement)));
      return [fact.object.name, fact.polarity, fact.condition];
    });
    assert.deepEqual(rows.sort(), expected.map((c) => [c.name, c.polarity, c.condition]).sort());
    const current = await store.recall(context, {
      query: 'current cats dogs snakes rodents',
      mode: 'graph',
      rerank: false,
    });
    assert.equal(current.analysis.current, true);
    assert.equal(current.channels.graph.state, 'used');
    const recalled = current.evidenceGroups.flatMap((g) => g.evidence.map((e) => e.factId));
    assert.deepEqual(new Set(recalled), new Set(facts.map((f) => f.factId)));
    return facts;
  }
  return { store, write, checkGraph, calls };
}

test('a whole-document conflict removes unrelated edges along with the old snake preference', async (t) => {
  const { store, write, checkGraph } = await setup(t, false);
  const id = await write(1, initial);
  await checkGraph(initial);
  await write(2, [admire], []);
  assert.equal((await store.get(context, id)).status, 'deleted');
  await checkGraph([admire]);
});

for (const reversal of [false, true]) {
  test(
    reversal
      ? 'explicit reversals replace cat and dog likes'
      : 'unmentioned cat and dog likes survive a snake update',
    async (t) => {
      const { store, write, checkGraph, calls } = await setup(t, true);
      const old = await write(1, initial);
      const before = await checkGraph(initial);
      const changed = reversal ? [admire, avoidCats, avoidDogs] : [admire];
      const remaining = reversal ? [rodents] : [cats, dogs, rodents];
      const proposed = [cats, dogs, rodents];
      const current = await write(
        2,
        changed,
        proposed,
        proposed.map((c) => remaining.includes(c)),
      );
      assert.deepEqual(calls, ['propose', 'verify']);
      const after = await checkGraph([...remaining, ...changed]);
      assert.notEqual(current, old);
      const residual = await store.get(context, old);
      assert.equal(residual.revision, before[0].revision + 1);
      for (const fact of after) {
        assert.equal(
          fact.memoryId,
          remaining.some((c) => c.statement === fact.statement) ? old : current,
        );
        assert(!before.some((previous) => previous.factId === fact.factId));
      }
    },
  );
}

test('appreciating snakes in nature can coexist with disliking them as pets', async (t) => {
  const { store, write, checkGraph } = await setup(t, false);
  const old = await write(1, [pets]);
  const [before] = await checkGraph([pets]);
  await write(2, [wild]);
  const after = await checkGraph([pets, wild]);
  assert(after.some((f) => f.factId === before.factId));
  assert.deepEqual((await store.conflicts(context, old)).conflicts, []);
});
