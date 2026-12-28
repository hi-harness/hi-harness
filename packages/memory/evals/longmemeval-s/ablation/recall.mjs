import { cpSync, existsSync } from 'node:fs';
import { createMemoryGenerationProjection } from '../../../dist/generation.js';
import assert from 'node:assert/strict';
import { selected, open, select, pathFor, model } from './fixture.mjs';
import { date, read, save, hash } from './common.mjs';
import { createChatMemoryAssessor } from '../../../../../apps/runtime-service/dist/bootstrap/memory/memory-recall-decision.js';
import { compileMemoryInjection } from '../../../../../apps/runtime-service/dist/bootstrap/memory/memory-context.js';
import { infer } from './inference.mjs';

// Mirror the foreground local request for an empty chat with no resident profile.
async function recall(db, projection, q, arm, control = false) {
  const query = Array.from(q.question.trim()).slice(0, 4096).join(''),
    now = date(q.question_date);
  const includeGraph = ['A', 'B'].includes(arm) ? false : 'stored';
  const search = async () => {
    const result = await db.store.recall(db.ctx, {
      query,
      mode: 'hybrid',
      includeGraph,
      filter: { excludeSourceKinds: ['original'] },
      topK: 5,
      rerank: false,
      maxContentChars: 4000,
      now,
    });
    const visible = await projection.filterForConversation(db.ctx, result.items, {
      conversationId: 'evaluation-query',
    });
    return { ...result, items: visible.slice(0, 5) };
  };
  const res = await search();
  const timings = [];
  for (let i = 0; i < 3 && !control; i++) {
    const start = performance.now();
    const repeat = await search();
    timings.push(performance.now() - start);
    assert.deepEqual(repeat.items, res.items);
  }
  for (const lane of ['keyword', 'vector', 'graph'])
    assert.equal(
      res.channels[lane].state,
      lane === 'graph' && !includeGraph ? 'not_requested' : 'used',
    );
  const ms = Number(timings.sort((a, b) => a - b)[1]?.toFixed(2));
  const items = res.items.map((r) => ({
    memoryId: r.memoryId,
    title: r.title,
    confidence: r.confidence,
    revision: r.revision,
    headingPath: r.headingPath,
    sourceSpan: r.sourceSpan,
    content: r.content,
    occurredAt: (r.source.factOccurredAt ?? r.source.occurredAt)?.slice(0, 10),
  }));
  const key = hash(JSON.stringify([model, query, now, items, res.partial]));
  if (control) return key;
  save(pathFor(q, 'replay-' + arm + '.json'), { items, partial: res.partial, query, now, key });
  const path = pathFor(q, key + '-injection.json');
  if (!existsSync(path)) {
    assert(process.env.REPLAY_ONLY !== '1', 'Missing cached injection');
    const startJudge = performance.now();
    let meter,
      called = false,
      pending;
    const assess = createChatMemoryAssessor({
      selection: async () => 'codex-luna',
      runtimes: {
        list: () => [{ kind: 'codex', profileId: 'eval' }],
        nativeInferenceModels: async () => [{ source: 'native', id: model, provider: 'openai' }],
        complete: async (_, profile, input) => {
          called = true;
          assert.equal(input.model, model);
          pending = infer(input.prompt, input.model, input.signal);
          meter = await pending;
          return meter.text;
        },
      },
    });
    const injection = await compileMemoryInjection(db.ctx, {
      query,
      now,
      recalls: [{ source: 'pa', items, partial: res.partial }],
      assessor: { assess },
      useLocalRrfFallback: true,
    });
    save(path, {
      text: injection.text,
      selected: injection.recalledMemories.map((v) => v.path),
      fallback: injection.text.includes('rrf_fallback'),
      called,
      usage: meter?.usage,
      elapsed: Math.round(performance.now() - startJudge),
    });
    // Wait for a cancelled driver to dispose before starting another measurement.
    if (pending) await pending.catch(() => {});
  }
  const injected = read(path);
  const targets = select(q)
    .filter((s) => s.isTarget)
    .map((s) => s.id);
  const hit = (target, r) => r.source.conversationId === target;
  const ranks = targets.map((t) => res.items.findIndex((r) => hit(t, r)) + 1);
  const sources = new Map(res.items.map((r) => ['local/' + r.memoryId, r.source.conversationId]));
  const after = targets.map((t) => injected.selected.findIndex((k) => sources.get(k) === t) + 1);
  save(pathFor(q, arm + '.json'), {
    arm,
    ms,
    key,
    ranks,
    after,
    count: items.length,
    selected: injected.selected.length,
    graphCandidates: res.channels.graph.candidateCount ?? 0,
  });
  console.log('recall', q.question_id, arm, ranks, after, injected.fallback);
}
const verify = process.argv.includes('--verify');
for (const q of selected()) {
  let baseline;
  assert(['raw', 'generated'].every((s) => existsSync(pathFor(q, s + '-done.json'))));
  const notes = await open(q, 'notes');
  try {
    const projection = createMemoryGenerationProjection(notes.manager, notes.store);
    assert.equal(await projection.residentMemorySnapshot(notes.ctx), undefined);
    for (const [source, arms] of [
      ['raw', ['A', 'C']],
      ['generated', ['B', 'D']],
      ['combined', ['E']],
    ]) {
      if (!verify && arms.every((a) => existsSync(pathFor(q, a + '.json')))) continue;
      if (source === 'combined' && !existsSync(pathFor(q, source)))
        cpSync(pathFor(q, 'raw'), pathFor(q, source), { recursive: true });
      const db = await open(q, source);
      try {
        if (source === 'combined')
          for (const doc of read(pathFor(q, 'notes.json')).docs)
            await db.upsert({ ...doc, buildGraph: false });
        const state = await db.drain();
        assert.equal(state.embedding.state, 'ready');
        const graph = read(pathFor(q, (source === 'combined' ? 'raw' : source) + '-done.json'))
          .state.graph;
        assert.equal(state.graph.indexVersion, graph.indexVersion);
        assert.equal(state.graph.readyDocuments, graph.readyDocuments);
        if (source === 'generated') baseline = await recall(db, projection, q, 'B', true);
        if (source === 'combined')
          assert.equal(
            await recall(db, projection, q, 'B', true),
            baseline ?? read(pathFor(q, 'B.json')).key,
            'Non-graph baseline mismatch for ' + q.question_id,
          );
        if (verify) {
          console.log('checked', q.question_id, source);
          continue;
        }
        for (const arm of arms)
          if (!existsSync(pathFor(q, arm + '.json'))) await recall(db, projection, q, arm);
      } finally {
        await db.close();
      }
    }
  } finally {
    await notes.close();
  }
}
