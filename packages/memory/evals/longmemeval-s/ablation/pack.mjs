import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { OUT, STORES, read, ids, hash } from './common.mjs';
const rows = [];
const cost = (u) => {
  const { key, ms, input, cached, output, calls } = u;
  assert.ok(key && ms > 0 && input > 0 && output > 0 && calls > 0 && cached <= input);
  return [key, calls, input, cached, output, ms];
};
for (const id of ids) {
  const meta = read(join(STORES, id + '_gen.meta.json'));
  const raw = read(join(process.env.RAW_STORES, id + '_arm4.meta.json'));
  const graph = read(join(OUT, id + '-build.json'));
  const old = read(join(STORES, id + '_graph.meta.json'));
  const build = {
    raw: [raw.ingest_ms, raw.embedTokens, raw.embedCalls, raw.jobs.failed],
    memory: [
      meta.gen_ms,
      meta.embedTokens,
      meta.codexCalls,
      meta.codexIn,
      meta.codexCached,
      meta.codexOut,
      meta.genDocs,
      meta.genRes.failedGroups,
    ],
    graph: [graph.chunks, graph.facts, graph.embedMs],
    batches: graph.costs.map(cost),
    legacy: [old.graphCalls, old.graphInputTokensEst, old.readyDocuments, old.failedJobs],
  };
  const joint = read(join(OUT, id + '-joint-grades.json'));
  const runs = {},
    grading = { joint: cost(joint.judge) };
  for (const phase of ['route', 'factor']) {
    const { grades, judge } = read(join(OUT, id + '-' + phase + '-grades.json'));
    const { pools } = read(join(OUT, id + '-' + phase + '.json'));
    grading[phase] = cost(judge);
    for (const [arm, pool] of Object.entries(pools)) {
      const r = read(join(OUT, id + '-' + arm + '.json'));
      assert.equal(r.poolHash, hash(JSON.stringify(pool)));
      assert.equal(r.model, process.env.MODEL || 'gpt-6-luna');
      const g = joint.grades[arm];
      assert.equal(g.reader.key, grades[arm].reader.key);
      assert.equal(g.rankKey, r.usage.key);
      const chars = pool.reduce(
        (n, c) =>
          n +
          c.parts.reduce((m, p) => m + p.content.length, 0) +
          (arm === 'E' && c.hint ? c.hint.length : 0),
        0,
      );
      assert.ok(chars <= 24000 && pool.length <= 40);
      runs[arm] = {
        pool: r.poolAll,
        n: r.n,
        chars,
        groups: r.groups,
        ranks: r.ranks,
        correct: g.correct,
        phaseCorrect: grades[arm].correct,
        position: g.position,
        retrievalMs: r.recallMs,
        rank: cost(r.usage),
        read: cost(g.reader),
      };
    }
  }
  rows.push({ id, type: read(join(OUT, id + '-R.json')).type, build, runs, grading });
}
writeFileSync(
  new URL('observations.jsonl', import.meta.url),
  rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
);
