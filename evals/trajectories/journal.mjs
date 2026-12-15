// The parent owns the clock, identities and files. No labels enter this module.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { channels, fieldsOf } from './schema.mjs';

export function journals(out, suiteRunId, jobs) {
  const dir = join(out, 'traces');
  mkdirSync(dir, { mode: 0o700 });
  const start = performance.now();
  const streams = new Map();
  let failure;
  for (const { trialId, attemptId } of jobs) {
    assert.match(attemptId, /^[a-f0-9-]{36}$/);
    assert.ok(!streams.has(attemptId));
    streams.set(attemptId, { trialId, attemptId, hash: createHash('sha256'), count: 0, agent: 0 });
  }
  function record(job, channel, kind, fields = {}) {
    if (failure) return;
    try {
      const stream = streams.get(job.attemptId);
      assert.equal(stream.trialId, job.trialId);
      assert.ok(!stream.terminal && channels.includes(channel));
      assert.match(kind, /^[a-z][a-z0-9_.-]{0,63}$/);
      const { trialId, attemptId } = stream;
      const seq = ++stream.count;
      const row = {
        suiteRunId,
        trialId,
        attemptId,
        seq,
        channel,
        kind,
        atMs: performance.now() - start,
        observedAt: new Date().toISOString(),
        fields: fieldsOf(fields),
      };
      const line = JSON.stringify(row) + '\n';
      appendFileSync(join(dir, attemptId + '.jsonl'), line, {
        mode: 0o600,
        flag: seq === 1 ? 'wx' : 'a',
      });
      stream.hash.update(line);
      if (channel === 'agent') stream.agent++;
      if (channel === 'engineering' && kind === 'attempt.finished')
        stream.terminal = row.fields.status;
    } catch (error) {
      // Never throw from a child IPC listener or retry a business action on a journal error.
      failure = error;
    }
  }
  function index() {
    if (failure) throw failure;
    return jobs.map(({ attemptId }) => {
      const { trialId, hash, count, agent, terminal } = streams.get(attemptId);
      assert.ok(terminal, 'Unfinished trace');
      return { trialId, attemptId, count, agent, terminal, digest: hash.digest('hex') };
    });
  }
  return { record, index };
}
