import type { ConversationSession, RuntimeAdapter, RuntimeSession } from '@hi-harness/contracts';
import { preparationTimeout } from './service.js';
import { waitUntil } from './wait-until.js';

interface Closing {
  adapter: RuntimeAdapter;
  session: RuntimeSession;
  pending?: Promise<void>;
}

// A timeout releases the caller, not the native writer. Operations on other
// conversation bindings never have to wait for this one.
export class SessionSetup {
  private readonly openings = new Map<string, Promise<void>>();
  private readonly closing = new Map<string, Closing>();

  busy(key: string) {
    return this.openings.has(key) || this.closing.has(key);
  }

  // Remember the exact handle on failure. The next request must finish
  // closing it before it can reuse the native binding.
  close(key: string, target: Closing): Promise<void> {
    const entry = this.closing.get(key);
    if (entry && entry.session !== target.session)
      return this.close(key, entry).then(() => this.close(key, target));
    if (entry?.pending) return entry.pending;
    this.closing.set(key, target);
    target.pending = Promise.resolve()
      .then(() => target.adapter.closeSession(target.session))
      .then(
        () => {
          this.closing.delete(key);
        },
        (error) => {
          delete target.pending;
          throw error;
        },
      );
    return target.pending;
  }

  finishClosing(key: string) {
    const entry = this.closing.get(key);
    return entry && this.close(key, entry);
  }

  async open(
    key: string,
    timeoutMs: number,
    start: (signal: AbortSignal) => Promise<ConversationSession>,
  ) {
    const signal = AbortSignal.timeout(timeoutMs);
    const timeout = () => new Error(preparationTimeout, { cause: signal.reason });
    // Waiting for the previous owner spends the same budget as session setup.
    for (;;) {
      const previous = this.openings.get(key) ?? this.finishClosing(key);
      if (!previous) break;
      await waitUntil(previous, signal);
      if (signal.aborted) throw timeout();
    }
    const pending = start(signal);
    // A later caller needs the end of this operation, not its result or error.
    const release = () => {
      this.openings.delete(key);
    };
    this.openings.set(key, pending.then(release, release));
    const result = await waitUntil(pending, signal);
    if (!result || signal.aborted) throw timeout();
    return result;
  }
}
