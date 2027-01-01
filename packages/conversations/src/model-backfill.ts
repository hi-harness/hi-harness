import type { RuntimeModelSelection } from '@hi-harness/contracts';
import type { MissingModelTarget } from './runtime-selection.js';

/** Only completed lookups enter the write phase. A stalled driver cannot write after timeout. */
export async function backfillModels(
  targets: MissingModelTarget[],
  resolve: (profileId: string) => Promise<RuntimeModelSelection | undefined>,
  commit: (target: MissingModelTarget, model: RuntimeModelSelection) => Promise<void>,
) {
  const profiles = new Set(targets.map((target) => target.profileId));
  const queue = profiles.values();
  const models = new Map<string, RuntimeModelSelection>();
  const failures: unknown[] = [];
  const controller = new AbortController();
  const deadline = new Promise<void>((done) =>
    controller.signal.addEventListener('abort', () => done(), { once: true }),
  );
  const timer = setTimeout(() => controller.abort(), 2500);
  async function worker() {
    while (!controller.signal.aborted) {
      const next = queue.next();
      if (next.done) return;
      try {
        const model = await resolve(next.value);
        if (model && !controller.signal.aborted) models.set(next.value, model);
      } catch (error) {
        if (!controller.signal.aborted) failures.push(error);
      }
    }
  }
  try {
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(4, profiles.size) }, worker)),
      deadline,
    ]);
    if (controller.signal.aborted) failures.push(new Error('Model discovery timed out'));
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  for (const target of targets) {
    const model = models.get(target.profileId);
    if (!model) continue;
    try {
      await commit(target, model);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Some models could not be restored');
}
