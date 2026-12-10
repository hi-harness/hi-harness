import type { RequestContext } from './common.js';

/**
 * Per-agent switch that stops automatic work from starting. It is the single control a person uses
 * to pause one agent's schedules, events and background jobs; other agents on the same account keep
 * working, and work already queued stays queued so resuming loses nothing.
 */
export interface AutomaticWorkSnapshot {
  paused: boolean;
  /** ISO instant of the last change; null while the switch has never been used. */
  changedAt: string | null;
}
export interface AutomaticWorkUpdate {
  paused: boolean;
}
export interface AutomaticWorkService {
  /** True while automatic work is paused; admission checks short-circuit on it. */
  paused(context: RequestContext): Promise<boolean>;
  snapshot(context: RequestContext): Promise<AutomaticWorkSnapshot>;
  update(context: RequestContext, input: AutomaticWorkUpdate): Promise<AutomaticWorkSnapshot>;
}
