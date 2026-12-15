import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { confined, digest } from '../core/files.mjs';
import { channels, fieldsOf, validKind } from './schema.mjs';

export async function verifyTrace(out, suiteRunId, entry, result) {
  const { trialId, attemptId } = result;
  assert.equal(entry.trialId, trialId);
  assert.equal(entry.attemptId, attemptId);
  assert.equal(entry.error, result.traceError);
  if (entry.error === 'trace_write_failed') {
    assert.equal(entry.terminal, result.status);
    assert.equal(entry.digest, undefined);
    return null;
  }
  assert.match(attemptId, /^[a-f0-9-]{36}$/);
  const file = await confined(out, 'traces/' + attemptId + '.jsonl');
  const data = await readFile(file);
  assert.equal(digest(data), entry.digest, 'Archive changed: trace ' + attemptId);
  const lines = data.toString().split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, entry.count);
  let last = 0;
  const events = lines.map((line, i) => {
    const e = JSON.parse(line);
    assert.equal(e.suiteRunId, suiteRunId);
    assert.equal(e.trialId, trialId);
    assert.equal(e.attemptId, attemptId);
    assert.equal(e.seq, i + 1);
    assert.ok(Number.isFinite(e.atMs) && e.atMs >= last);
    last = e.atMs;
    assert.ok(channels.includes(e.channel));
    assert.ok(validKind(e.kind));
    assert.deepEqual(e.fields, fieldsOf(e.fields));
    return e;
  });
  assert.equal(events.filter((e) => e.channel === 'agent').length, entry.agent);
  assert.equal(events[0].channel, 'engineering');
  assert.equal(events[0].kind, 'attempt.queued');
  assert.equal(events.at(-1).channel, 'engineering');
  assert.equal(events.at(-1).kind, 'attempt.finished');
  assert.equal(events.at(-1).fields.status, result.status);
  assert.equal(entry.terminal, result.status);
  return events;
}

export function selectTraces({ metadata, trials }, filters) {
  const { channel, trial, sample } = filters;
  if (channel !== undefined) assert.ok(channels.includes(channel), 'Use engineering or agent');
  const selected = trials.filter(
    ({ definition: d }) =>
      (!filters.case || filters.case.includes(d.caseId)) &&
      (trial === undefined || d.trialId === trial) &&
      (sample === undefined || d.sampleId === sample),
  );
  assert.ok(selected.length, 'No matching traces');
  return {
    suiteRunId: metadata.trace?.suiteRunId,
    trials: selected.map(({ definition: d, result, hash, trace }) => ({
      caseId: d.caseId,
      sampleId: d.sampleId,
      round: d.round,
      trialId: d.trialId,
      attemptId: result.attemptId,
      status: result.status,
      evidence: hash,
      ...(trace && { truncated: trace.some((e) => e.kind === 'trace.truncated') }),
      events: trace?.filter((e) => !channel || channel === e.channel) ?? null,
      ...((result.traceError || !trace) && { reason: result.traceError ?? 'trace_unavailable' }),
    })),
  };
}
