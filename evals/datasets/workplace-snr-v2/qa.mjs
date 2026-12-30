import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { infer } from '../../../packages/memory/evals/longmemeval-s/ablation/inference.mjs';

const [root, scope = 'pilot', repeats = '1'] = process.argv.slice(2);
assert(['pilot', 'all'].includes(scope) && /^[1-5]$/.test(repeats));
const model = 'gpt-6-luna';
const read = (name) => JSON.parse(readFileSync(join(root, name + '.json'), 'utf8'));
const { reader, judge } = JSON.parse(
  readFileSync(new URL('./prompts.json', import.meta.url), 'utf8'),
);
async function call(prompt) {
  const t = performance.now();
  try {
    const { text, usage, ms } = await infer(prompt, model);
    const row = { prompt, text, usage, ms };
    try {
      row.parsed = JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, ''));
    } catch {
      row.error = 'invalid_json';
    }
    return row;
  } catch {
    return { prompt, error: 'call_failed', ms: performance.now() - t };
  }
}
async function run({ user, tier, q, engine, trial }) {
  const plan = read(user + '.input'),
    key = read(user + '.gold').truth[q];
  const rows = plan.streams[tier];
  const lookup = (id) => {
    const r = rows.find((e) => e.id === id);
    assert(r);
    return { time: r.time, text: r.text };
  };
  const ids =
    engine === 'empty'
      ? []
      : engine === 'oracle'
        ? key.required
        : read([engine, user, tier].join('.')).runs[q].ids;
  const question = plan.questions[q];
  const inputs = ids.map((id, i) => ({ record: i + 1, ...lookup(id) }));
  const prompt = reader + JSON.stringify({ question, records: inputs });
  const file = join(root, ['qa', scope, engine, user, tier, q, trial, 'json'].join('.'));
  let previous;
  if (existsSync(file)) {
    previous = JSON.parse(readFileSync(file));
    assert.equal(previous.reader.prompt, prompt);
    if (previous.reader.error !== 'call_failed' || previous.previousReader) return;
  }
  const row = { scope, engine, user, tier, q, trial, model, ids, reader: await call(prompt) };
  if (previous) row.previousReader = previous.reader;
  const a = row.reader.parsed;
  if (
    typeof a?.answer === 'string' &&
    Array.isArray(a.citations) &&
    a.citations.every((i) => Number.isInteger(i) && i > 0 && i <= ids.length)
  ) {
    row.judge = await call(
      judge +
        JSON.stringify({
          question,
          reference: key.answer,
          facts: key.required.map(lookup),
          answer: a.answer,
        }),
    );
  }
  writeFileSync(file, JSON.stringify(row) + '\n');
  console.log(engine, user, tier, q, trial, row.judge?.parsed?.pass ?? 'unknown');
}
const work = [];
const hash = (s) => createHash('sha256').update(JSON.stringify(s)).digest('hex');
for (let user = 0; user < (scope === 'pilot' ? 3 : 20); user++) {
  const truth = read(user + '.gold').truth;
  for (const tier of scope === 'pilot' ? [1000] : [30, 200, 1000]) {
    for (const [q, key] of truth.entries()) {
      if (scope === 'pilot' && key.task !== [0, 4, 17][user]) continue;
      for (let trial = 1; trial <= Number(repeats); trial++)
        for (const engine of ['hh', 'mem0', 'linger', 'empty', 'oracle'])
          work.push({ user, tier, q, engine, trial });
    }
  }
}
work.sort((a, b) => hash(a).localeCompare(hash(b)));
await Promise.all(
  [0, 1].map(async () => {
    while (work.length) await run(work.shift());
  }),
);
