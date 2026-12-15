import assert from 'node:assert/strict';

// Each queued job keeps its place in the denominator, including cancellation.
export async function schedule(jobs, { parallel, signal, execute }) {
  assert.ok(
    Number.isSafeInteger(parallel) && parallel >= 1 && parallel <= 8,
    'Parallelism must be 1–8',
  );
  const queuedAt = performance.now();
  const results = new Array(jobs.length);
  let cursor = 0;
  async function drain() {
    while (cursor < jobs.length) {
      const i = cursor++,
        job = jobs[i];
      const queueMs = performance.now() - queuedAt;
      let result;
      try {
        result = signal?.aborted
          ? { status: 'not_executed', reason: 'cancelled' }
          : await execute(job, signal);
      } catch {
        result = { status: 'unknown', reason: 'worker_failed' };
      }
      results[i] = { trialId: job.trialId, attemptId: job.attemptId, queueMs, ...result };
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, drain));
  return results;
}
