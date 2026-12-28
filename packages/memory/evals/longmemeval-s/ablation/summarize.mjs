import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const file = (name) => new URL(name, import.meta.url);
const rows = readFileSync(file('observations.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));
assert.deepEqual(
  rows.map((r) => r.id),
  JSON.parse(readFileSync(file('ids.json'))),
);
const arms = ['A', 'B', 'C', 'D', 'E', 'R', 'M', 'G', 'MG'];
const sum = (a) => a.reduce((n, v) => n + Number(v), 0);
const avg = (a) => Math.round(sum(a) / a.length);
const percentile = (a, p) => a.slice().sort((a, b) => a - b)[Math.ceil(p * a.length) - 1];
const hit = (v, k) => v.ranks.length > 0 && v.ranks.every((i) => i > 0 && i <= k);
const total = (a, i) => sum(a.map((v) => v[i]));
const fmt = (n) => Number(n.toFixed(2));
const unique = new Map();
function add(u) {
  assert.ok(u.length === 6 && u.slice(1).every(Number.isFinite));
  if (unique.has(u[0])) assert.deepEqual(unique.get(u[0]), u);
  unique.set(u[0], u);
}
const out = [
  '# Paired recall measurements',
  '',
  'Counts are questions out of 20. Time is in milliseconds. Input includes cached tokens. Each arm is priced as a standalone run in tokens.',
  '',
];
function table(labels, records) {
  const widths = labels.map((label, i) =>
    Math.max(3, label.length, ...records.map((r) => String(r[i]).length)),
  );
  const line = (cols) => '| ' + cols.map((v, i) => String(v).padEnd(widths[i])).join(' | ') + ' |';
  out.push(line(labels), line(widths.map((n) => '-'.repeat(n))), ...records.map(line), '');
}
out.push('## Retrieval and reader results', '');
table(
  [
    'Arm',
    'Pool complete',
    'Top 3',
    'Top 5',
    'Top 10',
    'Correct',
    'Mean candidates',
    'Multi-chunk groups',
    'Mean chars',
  ],
  arms.map((a) => {
    const x = rows.map((r) => r.runs[a]);
    for (const v of x) {
      assert.equal(typeof v.correct, 'boolean');
      assert(v.n <= 40 && v.chars <= 24000);
      add(v.rank);
      add(v.read);
    }
    return [
      a,
      sum(x.map((v) => v.pool)),
      ...[3, 5, 10].map((k) => sum(x.map((v) => hit(v, k)))),
      sum(x.map((v) => v.correct)),
      fmt(sum(x.map((v) => v.n)) / x.length),
      sum(x.map((v) => v.groups)),
      avg(x.map((v) => v.chars)),
    ];
  }),
);
out.push('## Paired changes', '', 'Wins and losses compare the second arm with the first.', '');
table(
  ['Comparison', 'Top 5 wins', 'Top 5 losses', 'Answer wins', 'Answer losses', 'Net answers'],
  [
    ['A', 'B'],
    ['B', 'C'],
    ['B', 'D'],
    ['C', 'D'],
    ['D', 'E'],
    ['R', 'M'],
    ['R', 'G'],
    ['R', 'MG'],
    ['M', 'MG'],
    ['G', 'MG'],
  ].map(([a, b]) => {
    const d = [(v) => hit(v, 5), (v) => v.correct].flatMap((fn) =>
      [1, -1].map((i) => rows.filter((r) => fn(r.runs[b]) - fn(r.runs[a]) === i).length),
    );
    return [a + ' → ' + b, ...d, d[2] - d[3]];
  }),
);
out.push(
  '## Mean cost per query',
  '',
  'Recall includes local search and ranking. The separate reader and judge do not participate in retrieval. P50 and P95 sum observed local and model times per query before computing the percentile.',
  '',
);
table(
  [
    'Arm',
    'Search ms',
    'Rank input',
    'Cached',
    'Rank output',
    'P50 recall ms',
    'P95 recall ms',
    'Reader input',
    'Reader output',
  ],
  arms.map((a) => {
    const x = rows.map((r) => r.runs[a]),
      t = x.map((v) => v.retrievalMs + v.rank[5]);
    return [
      a,
      avg(x.map((v) => v.retrievalMs)),
      ...[2, 3, 4].map((i) => avg(x.map((v) => v.rank[i]))),
      percentile(t, 0.5),
      percentile(t, 0.95),
      ...[2, 4].map((i) => avg(x.map((v) => v.read[i]))),
    ];
  }),
);
const builds = rows.map((r) => r.build);
const graph = builds.flatMap((b) => b.batches);
graph.forEach(add);
for (const r of rows) Object.values(r.grading).forEach(add);
const g = [
  ...[1, 2, 3, 4].map((i) => total(graph, i)),
  total(graph, 5) + sum(builds.map((b) => b.graph[2])),
];
out.push(
  '## Build cost across 20 stores',
  '',
  'Historical raw and memory builds each include ingest. G and MG add the same new graph to those respective bases. Times sum service durations and are not parallel wall time. Local embedding tokens are not LLM calls.',
  '',
);
table(
  ['Arm', 'LLM calls', 'Input', 'Cached', 'Output', 'Build seconds'],
  ['R', 'M', 'G', 'MG'].map((a) => {
    const m = a.includes('M');
    const base = [
      ...[2, 3, 4, 5].map((i) => (m ? sum(builds.map((b) => b.memory[i])) : 0)),
      sum(builds.map((b) => (m ? b.memory[0] : b.raw[0]))),
    ];
    const t = base.map((n, i) => n + (a.includes('G') ? g[i] : 0));
    return [a, ...t.slice(0, 4), fmt(t[4] / 1000)];
  }),
);
out.push(
  'Raw embedding text tokens ' +
    sum(builds.map((b) => b.raw[1])) +
    '. Raw plus generated embedding text tokens ' +
    sum(builds.map((b) => b.memory[1])) +
    '. New graph facts ' +
    sum(builds.map((b) => b.graph[1])) +
    ' from ' +
    sum(builds.map((b) => b.graph[0])) +
    ' raw chunks. New graph embedding time ' +
    sum(builds.map((b) => b.graph[2])) +
    ' ms.',
  '',
);
out.push(
  'Historical generated documents ' +
    sum(builds.map((b) => b.memory[6])) +
    '. Failed generation groups ' +
    sum(builds.map((b) => b.memory[7])) +
    '. Failed raw jobs ' +
    sum(builds.map((b) => b.raw[3])) +
    '.',
  '',
);
out.push(
  'Historical graph over generated notes for route C–E only. Recorded calls ' +
    sum(builds.map((b) => b.legacy[0])) +
    ', estimated input tokens ' +
    sum(builds.map((b) => b.legacy[1])) +
    ', ready documents ' +
    sum(builds.map((b) => b.legacy[2])) +
    ', failed jobs ' +
    sum(builds.map((b) => b.legacy[3])) +
    '. Output tokens unavailable.',
  '',
);
const u = [...unique.values()];
out.push(
  'Distinct successful-run request keys including graph extraction, ranking, reading and grading ' +
    u.length +
    '. Recorded calls including captured retries ' +
    total(u, 1) +
    ', input ' +
    total(u, 2) +
    ', cached ' +
    total(u, 3) +
    ', output ' +
    total(u, 4) +
    '. Excludes setup probes, historical builds and any unmetered failures.',
  '',
);
out.push(
  '## Judge sensitivity',
  '',
  'The main score grades unique answers across all nine arms in a single blind comparison per question. The split score uses separate comparisons within each experiment.',
  '',
);
table(
  ['Arm', 'Joint', 'Split', 'Changed verdicts'],
  arms.map((a) => {
    const x = rows.map((r) => r.runs[a]);
    return [
      a,
      sum(x.map((v) => v.correct)),
      sum(x.map((v) => v.phaseCorrect)),
      sum(x.map((v) => v.correct !== v.phaseCorrect)),
    ];
  }),
);
for (const row of rows) {
  const verdicts = new Map();
  for (const run of Object.values(row.runs)) {
    if (verdicts.has(run.position)) assert.equal(verdicts.get(run.position), run.correct);
    verdicts.set(run.position, run.correct);
  }
  assert.equal(row.runs.B.rank[0], row.runs.M.rank[0]);
  assert.equal(row.runs.B.read[0], row.runs.M.read[0]);
}
const text = out.join('\n');
if (process.argv.includes('--check')) assert.equal(readFileSync(file('RESULTS.md'), 'utf8'), text);
else writeFileSync(file('RESULTS.md'), text);
