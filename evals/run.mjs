import { configure } from './environments/config.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { discover, select, plan } from './core/catalog.mjs';
import { root, bytes, write, moduleRef } from './core/files.mjs';
import { freeze, seal } from './core/archive.mjs';
import { schedule } from './core/scheduler.mjs';
import { dispatch } from './core/process.mjs';

const many = { type: 'string', multiple: true };
const single = { type: 'string' };
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    case: many,
    suite: many,
    tag: many,
    scope: many,
    stage: many,
    list: { type: 'boolean' },
    out: single,
    parallel: single,
    repeat: single,
  },
});
assert.equal(positionals.length, 1, 'Use suite or score');
const [command] = positionals;
if (command === 'score') {
  assert.deepEqual(Object.keys(values), ['out']);
  const { score } = await import('./core/score.mjs');
  process.stdout.write(bytes(await score(resolve(values.out))));
} else {
  assert.equal(command, 'suite');
  const selected = select(await discover(), values);
  if (values.list) {
    console.log(
      bytes(
        selected.map(({ spec, hash, samples, stages }) => ({
          id: spec.id,
          stages,
          scope: spec.scope,
          suites: spec.suites,
          tags: spec.tags ?? [],
          samples: samples.length,
          hash,
        })),
      ),
    );
  } else {
    assert.ok(values.out, 'Provide an unused --out directory');
    const out = resolve(values.out);
    const parallel = Number(values.parallel ?? 1);
    assert.ok(Number.isInteger(parallel) && parallel >= 1 && parallel <= 8, 'Invalid parallelism');
    const frozen = plan(selected, Number(values.repeat ?? 1));
    const scoring = {};
    for (const name of ['metrics', 'score']) scoring[name] = (await moduleRef('core', name)).hash;
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    const metadata = { revision, node: process.version, scoring };
    const settings = await configure(selected);
    Object.assign(metadata, settings.metadata);
    const manifest = await freeze(out, frozen, metadata);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    const results = await schedule(frozen.execution, {
      parallel,
      signal: controller.signal,
      execute: (job, signal) => dispatch(job, signal, settings.environmentFor(job)),
    });
    await seal(out, results, manifest);
    // Run the same offline entry point as a later replay, after all environments close.
    const report = JSON.parse(
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), 'score', '--out', out], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: {},
      }),
    );
    await write(join(out, 'report.json'), report);
    console.log(bytes({ counts: report.counts, report: join(out, 'report.json') }));
    if (report.counts.pass !== results.length) process.exitCode = 1;
  }
}
