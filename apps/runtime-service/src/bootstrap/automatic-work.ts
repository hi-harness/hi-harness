import { z } from 'zod';
import {
  ApplicationError,
  assertDataScope,
  type AutomaticWorkService,
  type AutomaticWorkSnapshot,
  type RequestContext,
} from '@hh/contracts';
import type { StorageService } from '@hh/storage';

const stateSchema = z.strictObject({
  paused: z.boolean(),
  changedAt: z.number().finite().nullable(),
});
type State = z.infer<typeof stateSchema>;
const collection = 'automatic-work';
const id = 'switch';
const initial: State = { paused: false, changedAt: null };

/**
 * Persists one automatic work switch per agent. Admission checks run in the agent's own data scope,
 * so pausing one agent stops only that agent's schedules, events and background jobs while the other
 * agents on the same account keep working.
 */
export function createAutomaticWorkService(options: {
  storage: StorageService;
  now?: () => number;
}): AutomaticWorkService {
  const now = options.now ?? Date.now;
  function view(state: State): AutomaticWorkSnapshot {
    return {
      paused: state.paused,
      changedAt: state.changedAt === null ? null : new Date(state.changedAt).toISOString(),
    };
  }
  async function read(context: RequestContext): Promise<State> {
    assertDataScope(context.scope);
    const row = await options.storage.transaction(context, (tx) => tx.get<State>(collection, id));
    return row ? stateSchema.parse(row.value) : initial;
  }
  return {
    async paused(context) {
      return (await read(context)).paused;
    },
    async snapshot(context) {
      return view(await read(context));
    },
    async update(context, input) {
      if (typeof input?.paused !== 'boolean')
        throw new ApplicationError('invalid_request', 'A paused flag is required');
      const state = await options.storage.transaction(context, async (tx) => {
        const row = await tx.get<State>(collection, id);
        const current = row ? stateSchema.parse(row.value) : initial;
        if (current.paused === input.paused) return current;
        const value: State = { paused: input.paused, changedAt: now() };
        await tx.put(collection, { id, expectedRevision: row?.revision ?? null, value });
        return value;
      });
      return view(state);
    },
  };
}
