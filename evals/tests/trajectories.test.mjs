import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freeze, restore, seal } from '../core/archive.mjs';
import { discover, plan, select } from '../core/catalog.mjs';
import { dispatch } from '../core/process.mjs';
import { schedule } from '../core/scheduler.mjs';
import { score } from '../core/score.mjs';
import { journals } from '../trajectories/journal.mjs';
import { selectTraces } from '../trajectories/read.mjs';
import { recordRun, recordUsage } from '../adapters/run-trace.mjs';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hh-trace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'run');
}
const cases = async () => plan(select(await discover(), { case: ['events.delivery'] }));
test('an interrupted attempt retains its prefix, queued cancellations have no agent evidence', async (t) => {
  const out = await scratch(t);
  const p = await cases();
  const trace = { version: 1, suiteRunId: randomUUID() };
  const manifest = await freeze(out, p, { scoring: {}, trace });
  const journal = journals(out, trace.suiteRunId, p.execution);
  const controller = new AbortController();
  const results = await schedule(p.execution, {
    parallel: 1,
    signal: controller.signal,
    observe: (job, kind, fields) => journal.record(job, 'engineering', kind, fields),
    async execute(job) {
      await journal.record(job, 'agent', 'event.ingested', {
        requestId: 'one',
        payload: 'sensitive',
        token: 'private',
        target: '/secret/path',
      });
      const prefix = await readFile(join(out, 'traces', job.attemptId + '.jsonl'), 'utf8');
      assert.match(prefix, /event.ingested/);
      controller.abort();
      return { status: 'unknown', reason: 'worker_exit' };
    },
  });
  assert.deepEqual(
    results.map((r) => r.reason),
    ['worker_exit', 'cancelled', 'cancelled'],
  );
  await seal(out, results, manifest, await journal.index());
  const archive = await restore(out, { includeTraces: true });
  const view = selectTraces(archive, { channel: 'agent' });
  assert.deepEqual(
    view.trials.map((t) => t.events.length),
    [1, 0, 0],
  );
  assert.doesNotMatch(JSON.stringify(view), /private|secret|sensitive/);
  const [first] = p.execution;
  const engineering = selectTraces(archive, { channel: 'engineering', trial: first.trialId });
  assert.equal(engineering.trials.length, 1);
  assert.equal(engineering.trials[0].events.at(-1).fields.reason, 'worker_exit');
  const row = (await score(out)).metrics[0];
  assert.equal(row.coverage, 0);
  assert.equal(row.unknown, 2);
  assert.equal(row.not_executed, 4);
  const file = join(out, 'traces', first.attemptId + '.jsonl');
  await appendFile(file, ' ');
  await assert.rejects(score(out), /Archive changed: trace/);
});

test('a missing or swapped trace index cannot be downgraded to a legacy run', async (t) => {
  const out = await scratch(t),
    p = await cases();
  const trace = { version: 1, suiteRunId: randomUUID() };
  const manifest = await freeze(out, p, { scoring: {}, trace });
  const journal = journals(out, trace.suiteRunId, p.execution);
  const results = await schedule(p.execution, {
    parallel: 2,
    observe: (job, kind, fields) => journal.record(job, 'engineering', kind, fields),
    execute: (job, signal) =>
      dispatch({ ...job, adapterHash: 'invalid' }, signal, {}, (...e) => journal.record(job, ...e)),
  });
  assert.ok(results.every((r) => r.reason === 'setup_failed'));
  assert.ok(
    results.every(
      (r) =>
        r.diagnostics[0].errorName === 'AssertionError' &&
        r.diagnostics[0].location.startsWith('files.mjs:'),
    ),
  );
  await seal(out, results, manifest, await journal.index());
  const archive = await restore(out, { includeTraces: true });
  for (const { trace: events } of archive.trials) {
    assert.ok(events.some((e) => e.kind === 'setup.failed'));
    assert.ok(events.every((e) => e.channel === 'engineering'));
  }
  const file = join(out, 'seal.json');
  const data = JSON.parse(await readFile(file));
  data.traces.reverse();
  await writeFile(file, JSON.stringify(data));
  await assert.rejects(restore(out), assert.AssertionError);
  delete data.traces;
  await writeFile(file, JSON.stringify(data));
  await assert.rejects(restore(out), /Missing trace index/);
});

test('legacy result replay remains available without invented history', async (t) => {
  const out = await scratch(t),
    p = await cases();
  const manifest = await freeze(out, p, { scoring: {} });
  await seal(
    out,
    p.execution.map(({ trialId, attemptId }) => ({ trialId, attemptId, status: 'not_executed' })),
    manifest,
  );
  const view = selectTraces(await restore(out, { includeTraces: true }), { sample: 'payments' });
  assert.equal(view.trials[0].reason, 'trace_unavailable');
  assert.equal(view.trials[0].events, null);
  assert.equal((await score(out)).counts.not_executed, 3);
});

test('missing public Run or call detail is an explicit gap, never a zero count', async () => {
  const seen = [];
  const trace = (kind, fields) => seen.push({ kind, ...fields });
  await recordRun(
    { signal: AbortSignal.abort(), url: 'http://127.0.0.1:1' },
    { conversationId: 'a', messageId: 'b' },
    { runId: 'c' },
    trace,
  );
  recordUsage(trace, 'c', { complete: true, operations: [{ id: 'run:c', calls: [] }] });
  assert.deepEqual(
    seen.map((e) => e.kind),
    ['run.unavailable', 'model.operation', 'calls.unavailable'],
  );
});

test('bad events and an unwritable journal stay local while sibling evidence seals', async (t) => {
  const out = await scratch(t),
    p = await cases();
  const trace = { version: 1, suiteRunId: randomUUID() };
  const manifest = await freeze(out, p, { scoring: {}, trace });
  const journal = journals(out, trace.suiteRunId, p.execution);
  const [bad, blocked] = p.execution;
  await writeFile(join(out, 'traces', blocked.attemptId + '.jsonl'), 'pre-existing');
  const results = await schedule(p.execution, {
    parallel: 3,
    observe: (job, kind, fields) => journal.record(job, 'engineering', kind, fields),
    async execute(job) {
      if (job === bad) journal.record(job, 'agent', 'INVALID');
      journal.record(job, 'agent', 'event.ingested', { requestId: 'one' });
      return {
        status: 'observed',
        observation: {
          complete: true,
          evaluation: { decisions: [] },
          deliveries: [],
          requestId: 'one',
        },
      };
    },
  });
  await seal(out, results, manifest, await journal.index());
  const report = await score(out);
  assert.deepEqual(
    report.trials.map((t) => t.traceError),
    ['invalid_event', 'trace_write_failed', undefined],
  );
  const saved = await restore(out, { includeTraces: true });
  const [a, b, c] = selectTraces(saved, {}).trials;
  assert.ok(a.events.some((e) => e.kind === 'trace.invalid'));
  assert.ok(a.events.some((e) => e.kind === 'event.ingested'));
  assert.equal(b.events, null);
  assert.equal(b.reason, 'trace_write_failed');
  assert.equal(report.trials[1].diagnostics[0].errorCode, 'EEXIST');
  assert.equal(c.events.at(-1).kind, 'attempt.finished');
  assert.ok(c.events.some((e) => e.kind === 'event.ingested'));
});
