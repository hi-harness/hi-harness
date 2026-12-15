import { diagnostic } from './diagnostics.mjs';
import assert from 'node:assert/strict';

// Each queued job keeps its place in the denominator, including cancellation.
export async function schedule(jobs, { parallel, signal, execute, observe }) {
  assert.ok(
    Number.isSafeInteger(parallel) && parallel >= 1 && parallel <= 8,
    'Parallelism must be 1–8',
  );
  const queuedAt = performance.now();
  for (const job of jobs) observe?.(job, 'attempt.queued');
  const results = new Array(jobs.length);
  let cursor = 0;
  async function drain() {
    while (cursor < jobs.length) {
      const i = cursor++,
        job = jobs[i];
      const queueMs = performance.now() - queuedAt;
      let result;
      try {
        if (!signal?.aborted) observe?.(job, 'attempt.admitted', { queueMs });
        result = signal?.aborted
          ? { status: 'not_executed', reason: 'cancelled' }
          : await execute(job, signal);
      } catch (error) {
        const details = diagnostic(error);
        observe?.(job, 'worker.failed', details);
        result = {
          status: 'unknown',
          reason: 'worker_failed',
          diagnostics: [{ phase: 'dispatch', ...details }],
        };
      }
      const { status, reason, httpStatus, setupMs, elapsedMs } = result;
      await observe?.(job, 'attempt.finished', {
        status,
        reason,
        httpStatus,
        queueMs,
        setupMs,
        elapsedMs,
      });
      results[i] = { trialId: job.trialId, attemptId: job.attemptId, queueMs, ...result };
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, drain));
  return results;
}
