// The parent owns the clock, identities and files. No labels enter this module.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { diagnostic } from '../core/diagnostics.mjs';
import { channels, fieldsOf, validKind } from './schema.mjs';

export function journals(out, suiteRunId, jobs) {
  const dir = join(out, 'traces');
  mkdirSync(dir, { mode: 0o700 });
  const start = performance.now();
  const streams = new Map();
  for (const { trialId, attemptId } of jobs) {
    assert.match(attemptId, /^[a-f0-9-]{36}$/);
    assert.ok(!streams.has(attemptId));
    streams.set(attemptId, {
      trialId,
      attemptId,
      hash: createHash('sha256'),
      count: 0,
      agent: 0,
      pending: Promise.resolve(),
    });
  }

  // Per-attempt ordering, one file handle per active worker. A queued job
  // allocates no descriptor until it is admitted or cancelled.
  function record(job, channel, kind, fields = {}) {
    const stream = streams.get(job.attemptId);
    assert.equal(stream.trialId, job.trialId);
    assert.ok(!stream.terminal, 'Event after terminal state');
    const { trialId, attemptId } = stream;
    if (
      !channels.includes(channel) ||
      kind === 'trace.invalid' ||
      !fields ||
      typeof fields !== 'object' ||
      !validKind(kind)
    ) {
      stream.invalid = true;
      channel = 'engineering';
      kind = 'trace.invalid';
      fields = { reason: 'invalid_event' };
    }
    const row = {
      suiteRunId,
      trialId,
      attemptId,
      seq: ++stream.count,
      channel,
      kind,
      atMs: performance.now() - start,
      observedAt: new Date().toISOString(),
      fields: fieldsOf(fields),
    };
    const line = JSON.stringify(row) + '\n';
    stream.hash.update(line);
    if (channel === 'agent') stream.agent++;
    if (row.seq === 1 && kind === 'attempt.queued') {
      stream.prefix = line;
      return;
    }
    const terminal = channel === 'engineering' && kind === 'attempt.finished';
    if (terminal) stream.terminal = row.fields.status;
    stream.pending = stream.pending.then(async () => {
      if (!stream.failed) {
        try {
          stream.file ??= await open(join(dir, attemptId + '.jsonl'), 'wx', 0o600);
          await stream.file.writeFile((stream.prefix ?? '') + line);
          stream.prefix = '';
        } catch (error) {
          stream.failed = diagnostic(error);
        }
      }
      if (terminal && stream.file) {
        try {
          await stream.file.close();
        } catch (error) {
          stream.failed = diagnostic(error);
        }
      }
    });
    return stream.pending;
  }

  async function index() {
    return Promise.all(
      jobs.map(async ({ attemptId }) => {
        const stream = streams.get(attemptId);
        await stream.pending;
        const { trialId, hash, count, agent, terminal } = stream;
        assert.ok(terminal, 'Unfinished trace');
        const identity = { trialId, attemptId, terminal };
        if (stream.failed)
          return { ...identity, error: 'trace_write_failed', diagnostic: stream.failed };
        return {
          ...identity,
          count,
          agent,
          digest: hash.digest('hex'),
          ...(stream.invalid && { error: 'invalid_event' }),
        };
      }),
    );
  }
  return { record, index };
}
