import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { root, read, bytes } from '../core/files.mjs';
import { discover, select, plan } from '../core/catalog.mjs';
import { cost, reduce } from '../core/metrics.mjs';
import { schedule } from '../core/scheduler.mjs';
import { freeze, seal } from '../core/archive.mjs';
import { score } from '../core/score.mjs';

async function scratch(t) {
  const path = await mkdtemp(join(tmpdir(), 'platform-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
test('adding one folder suffices and selection preserves input and label identity', async (t) => {
  const base = await scratch(t);
  const path = join(base, 'cases', 'new', 'nested');
  await mkdir(path, { recursive: true });
  await cp(join(root, 'cases', 'events', 'delivery'), path, { recursive: true });
  const manifest = await read(join(path, 'case.json'));
  manifest.id = 'another.case';
  manifest.tags = ['new'];
  await writeFile(join(path, 'case.json'), bytes(manifest));
  const labels = join(path, 'labels.jsonl');
  const lines = (await readFile(labels, 'utf8')).trim().split('\n');
  await writeFile(labels, lines.reverse().join('\n'));
  const entries = await discover(base);
  const selected = select(entries, {
    scope: ['stage'],
    tag: ['new'],
    stage: ['event-delivery'],
    suite: ['events', 'offline'],
  });
  assert.deepEqual(
    selected.map((c) => c.spec.id),
    ['another.case'],
  );
  assert.throws(() => select(entries, { case: ['missing'] }), /Unknown/);
  const frozen = plan(selected, 2);
  assert.equal(frozen.execution.length, 6);
  assert.equal(new Set(frozen.execution.map((j) => j.trialId)).size, 6);
  assert.doesNotMatch(bytes(frozen.execution), /"expected"|"checks"|"grader"|"labels"/);
  for (const [i, job] of frozen.execution.entries()) {
    const label = frozen.grading[i];
    assert.equal(job.trialId, label.trialId);
    assert.equal(
      label.checks.find((c) => c.unitId === 'payments').expected,
      label.sampleId === 'payments',
    );
  }
  await writeFile(labels, lines.slice(1).join('\n'));
  await assert.rejects(discover(base), /IDs differ/);
  await writeFile(labels, lines.concat(lines).join('\n'));
  await assert.rejects(discover(base), /duplicate sample/);
  await rm(labels);
  await symlink(join(path, 'inputs.jsonl'), labels);
  await assert.rejects(discover(base), /linked path/);
});

test('bounded dispatch keeps cancelled and failed jobs in stable order', async () => {
  const c = new AbortController();
  const results = await schedule(
    [1, 2, 3, 4].map((i) => ({ trialId: i })),
    {
      parallel: 2,
      signal: c.signal,
      execute: async (job) => {
        if (job.trialId === 1) {
          await delay(15);
          return { status: 'observed' };
        }
        c.abort();
        throw Error('failed');
      },
    },
  );
  assert.deepEqual(
    results.map((r) => r.status),
    ['observed', 'unknown', 'not_executed', 'not_executed'],
  );
  assert.deepEqual(
    results.map((r) => r.trialId),
    [1, 2, 3, 4],
  );
});

test('operation totals, retries, repeated IDs and absent call details use separate counters', () => {
  const usage = { inputTokens: 7, outputTokens: 3, cachedInputTokens: 4, reasoningOutputTokens: 2 };
  const op = {
    id: 'a',
    usage,
    calls: [
      { id: 'failed', status: 'failed' },
      { id: 'retry', usage },
      { id: 'retry', usage },
    ],
  };
  assert.deepEqual(cost({ complete: true, operations: [op, op] }), {
    tokens: 10,
    calls: 2,
    knownCalls: 2,
    knownTokens: 10,
  });
  assert.deepEqual(cost({ complete: true, operations: [{ id: 'b', usage }] }), {
    tokens: 10,
    calls: null,
    knownCalls: 0,
    knownTokens: 10,
  });
  assert.deepEqual(cost({ complete: true, operations: [{ ...op, usage: null }] }), {
    tokens: null,
    calls: 2,
    knownCalls: 2,
    knownTokens: 10,
  });
  assert.equal(cost().tokens, null);
});

test('confusion counts use labeled opportunities and never interpret unknown as a negative', () => {
  const checks = [
    [true, true],
    [true, false],
    [false, true],
    [false, false],
    [false, null],
  ].map(([expected, observed]) => ({
    stage: 'notification',
    predicate: 'received',
    expected,
    observed,
  }));
  const trial = { caseId: 'demo', cost: cost(), checks, verdict: 'fail' };
  const { metrics } = reduce([
    { ...trial, scope: 'stage' },
    { ...trial, scope: 'e2e' },
  ]);
  assert.equal(metrics.length, 2);
  const { TP, FP, TN, FN, unknown, coverage, f1 } = metrics[0];
  assert.deepEqual([TP, FP, TN, FN, unknown, coverage, f1], [1, 1, 1, 1, 1, 0.8, 0.5]);
  assert.equal(reduce([{ ...trial, checks: [checks[4]] }]).metrics[0].precision, null);
});

test('offline replay grades observations, rejects changed evidence and preserves missing trials', async (t) => {
  const out = join(await scratch(t), 'run');
  const p = plan(select(await discover(), { case: ['events.delivery'] }));
  const manifest = await freeze(out, p, { scoring: {} });
  const results = p.execution.map(({ trialId, attemptId }) => ({
    trialId,
    attemptId,
    status: 'not_executed',
  }));
  results[0].status = 'observed';
  results[0].observation = {
    complete: true,
    evaluation: {
      decisions: [
        { target: { id: 'payments' }, tag: 'do' },
        { target: { id: 'reconciliation' }, tag: 'record' },
      ],
    },
    requestId: 'a',
    deliveries: [{ target: 'reconciliation', requests: ['a'] }],
  };
  await seal(out, results, manifest);
  const report = await score(out);
  const delivery = report.metrics.find((m) => m.stage === 'event-delivery');
  assert.deepEqual(
    [delivery.FN, delivery.FP, delivery.unknown, delivery.not_executed],
    [1, 1, 0, 4],
  );
  assert.equal(delivery.coverage, 1);
  assert.equal(delivery.plannedCoverage, 2 / 6);
  assert.equal(report.metrics.find((m) => m.stage === 'event-route').TP, 1);
  assert.equal(report.counts.not_executed, 2);
  const [file] = await readdir(join(out, 'evidence'));
  await writeFile(join(out, 'evidence', file), '{}');
  await assert.rejects(score(out), /Archive changed/);
});

test('a partial recall preserves uncertainty even with a plausible top hit', async (t) => {
  const out = join(await scratch(t), 'run');
  const p = plan(select(await discover(), { case: ['memory.recall'] }));
  const manifest = await freeze(out, p, { scoring: {} });
  await seal(
    out,
    p.execution.map(({ trialId, attemptId }) => ({
      trialId,
      attemptId,
      status: 'observed',
      observation: { ids: ['release'], complete: false, reason: 'jev_not_available' },
    })),
    manifest,
  );
  const report = await score(out);
  assert.equal(report.metrics[0].coverage, 0);
  assert.equal(report.metrics[0].TP, 0);
  assert.equal(report.metrics[0].TN, 0);
  assert.equal(report.trials[0].reason, 'jev_not_available');
});

test('route evidence survives delivery timeout and skipped samples stay outside execution coverage', async (t) => {
  const out = join(await scratch(t), 'run');
  const p = plan(select(await discover(), { case: ['events.delivery'] }));
  const manifest = await freeze(out, p, { scoring: {} });
  const results = p.execution.map(({ trialId, attemptId }) => ({
    trialId,
    attemptId,
    status: 'not_executed',
  }));
  Object.assign(results[0], {
    status: 'unknown',
    reason: 'timeout',
    observation: {
      complete: false,
      completeByStage: { 'event-route': true, 'event-delivery': false },
      evaluation: {
        decisions: [
          { target: { id: 'payments' }, tag: 'do' },
          { target: { id: 'reconciliation' }, tag: 'record' },
        ],
      },
      deliveries: [],
      requestId: 'payments',
    },
  });
  await seal(out, results, manifest);
  const report = await score(out);
  const route = report.metrics.find((m) => m.stage === 'event-route'),
    delivery = report.metrics.find((m) => m.stage === 'event-delivery');
  assert.deepEqual(
    [route.TP, route.TN, route.unknown, route.not_executed, route.coverage],
    [1, 1, 0, 4, 1],
  );
  assert.deepEqual(
    [delivery.FN, delivery.TN, delivery.unknown, delivery.not_executed, delivery.coverage],
    [0, 0, 2, 4, 0],
  );
  assert.equal(report.trials[0].verdict, 'unknown');
});

test('every E2E sample requires a task check', async (t) => {
  const base = await scratch(t),
    dest = join(base, 'cases', 'sample');
  await cp(join(root, 'cases', 'goals', 'board'), dest, { recursive: true });
  const labels = join(dest, 'labels.jsonl');
  const row = JSON.parse(await readFile(labels, 'utf8'));
  row.checks = row.checks.filter((c) => c.stage !== 'task');
  await writeFile(labels, JSON.stringify(row) + '\n');
  await assert.rejects(discover(base), /requires a task check/);
});

test('offline scoring rejects changed helper hashes', async (t) => {
  const { codeHashes } = await import('../core/files.mjs');
  const modules = await codeHashes();
  for (const file of [
    'core/archive.mjs',
    'adapters/transport.mjs',
    'environments/runtime.mjs',
    'trajectories/read.mjs',
  ])
    assert.match(modules[file], /^[a-f0-9]{64}$/);
  modules['adapters/transport.mjs'] = '0'.repeat(64);
  const out = join(await scratch(t), 'run');
  const manifest = await freeze(out, { execution: [], grading: [] }, { modules, scoring: {} });
  await seal(out, [], manifest);
  await assert.rejects(score(out), /Eval source changed: adapters\/transport/);
});

test('a source export can run without Git metadata', async (t) => {
  const { gitState } = await import('../core/platform.mjs');
  assert.deepEqual(gitState(await scratch(t)), { revision: null, dirty: null });
});

test('an interrupted receiver retains a proven misdelivery without inferring negative receipts', async (t) => {
  const out = join(await scratch(t), 'run');
  const p = plan(select(await discover(), { case: ['events.delivery'] }));
  const manifest = await freeze(out, p, { scoring: {} });
  const results = p.execution.map(({ trialId, attemptId }) => ({
    trialId,
    attemptId,
    status: 'not_executed',
  }));
  Object.assign(results[0], {
    status: 'unknown',
    reason: 'timeout',
    observation: {
      complete: false,
      completeByStage: { 'event-delivery': false },
      observedUnits: { 'event-delivery': ['reconciliation'] },
      deliveries: [{ target: 'reconciliation', requests: ['payments'] }],
      requestId: 'payments',
    },
  });
  await seal(out, results, manifest);
  const report = await score(out);
  const row = report.metrics.find((m) => m.stage === 'event-delivery');
  assert.deepEqual([row.FP, row.FN, row.unknown, row.not_executed], [1, 0, 1, 4]);
  assert.equal(report.trials[0].verdict, 'fail');
});
