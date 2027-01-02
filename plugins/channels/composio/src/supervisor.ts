import { randomUUID } from 'node:crypto';
import type { Composio } from '@composio/core';
import { ChannelError, type ChannelSettings } from '@hi-harness/contracts';
import type { ChannelPluginContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import { activityPreview } from './activity.js';
import { normalizeTriggerPayload, triggerIdentity } from './payload.js';
import { api, projectHeaders, RetryAfterError, type ProjectBinding } from './project.js';
import {
  createRealtimeListener,
  type createEnvironmentMonitor,
  type MonitorOptions,
  type RealtimeListener,
  type ProbeReason,
} from './realtime.js';
import type { Failure, WorkerOptions } from './realtime-protocol.js';
import {
  computeBackoffMs,
  MAX_TIMER_MS,
  MIN_RETRY_MS,
  QUOTA_RETRY_MS,
  STABLE_RESET_MS,
  systemClock,
} from './retry.js';

// This symbol is private to the implementation and cannot come from JSON configuration.
export const runtimeOptions = Symbol('composio.runtime');
export interface RuntimeOptions extends MonitorOptions {
  random?: () => number;
  apiBaseUrl?: string;
  wsOrigin?: string;
  timeouts?: WorkerOptions['timeouts'];
  accountTimeoutMs?: number;
}

interface Binding {
  project: ProjectBinding;
  sdk: Composio;
  linked: string;
}
interface Context {
  host: ChannelPluginContext;
  runtime: RuntimeOptions;
  monitor: ReturnType<typeof createEnvironmentMonitor>;
  user: string;
  id: string;
  title(slug: string): string;
  list(
    binding: Binding,
    signal: AbortSignal,
    checkCooldown: () => void,
  ): Promise<ChannelSettings['subscriptions']>;
}

function classify(error: unknown, phase: Failure['phase']): Failure {
  if (
    error instanceof ChannelError &&
    (error.code === 'unauthorized' || error.code === 'insufficient_scope')
  )
    return { phase, reason: error.code, policy: 'permanent' };
  const timeout = error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);
  return {
    phase,
    policy: 'transient',
    reason:
      error instanceof RetryAfterError
        ? 'rate_limited'
        : timeout
          ? 'response_timeout'
          : 'unavailable',
  };
}

export function createSupervisor({ host, runtime, monitor, user, id, title, list }: Context) {
  const { clock = systemClock, timers = globalThis } = runtime;
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([host.signal, shutdown.signal]);
  let binding: Binding | undefined;
  let unsubscribe: (() => void) | undefined;
  let listener: RealtimeListener | undefined;
  let generation = 0;
  let delivered = false;
  let lastReceivedAt: string | undefined;
  const writes = new Set<Promise<void>>();
  let subscriptions: ChannelSettings['subscriptions'] = [];
  let discoveryConfirmed = false;
  let configRevision = 0;
  let pending: Promise<void> | undefined;
  let refresh: AbortController | undefined;
  let stopped: Promise<void> | undefined;
  let paused = false;
  let failures = 0;
  let lastFailure = 0;
  let policy: Failure['policy'] = 'transient';
  let stable: NodeJS.Timeout | undefined;
  let retry: NodeJS.Timeout | undefined;
  let retryNotBeforeMono = 0;
  let diagnostic: { phase: Failure['phase']; reason: Failure['reason']; at: number } | undefined;

  function report(phase: Failure['phase'], reason?: Failure['reason'], delay?: number) {
    if (lifetime.aborted) return;
    const at = clock.nowMono();
    if (reason) {
      if (
        diagnostic?.phase === phase &&
        diagnostic.reason === reason &&
        at - diagnostic.at < 300_000
      )
        return;
      diagnostic = { phase, reason, at };
    } else {
      if (!diagnostic) return;
      diagnostic = undefined;
    }
    const now = new Date(clock.nowWall()).toISOString();
    host.reportSyncStatus?.(
      {
        groupId: 'events',
        runId: randomUUID(),
        phase,
        startedAt: now,
        lastProgressAt: now,
        endedAt: now,
        ...(reason
          ? { state: 'failed', error: reason }
          : { state: 'succeeded', lastSuccessAt: now }),
        ...(delay !== undefined
          ? {
              counts: {
                attempt: failures,
                retryInMs: Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(delay)),
              },
            }
          : {}),
      },
      'background',
    );
  }

  function confirmed(current = listener) {
    return (
      !!current &&
      current === listener &&
      !lifetime.aborted &&
      !paused &&
      (current.state() === 'subscribed' || current.state() === 'probing')
    );
  }
  function needed() {
    return !!binding && !lifetime.aborted && (!discoveryConfirmed || subscriptions.length > 0);
  }
  function clearRetry() {
    timers.clearTimeout(retry);
    retry = undefined;
  }
  function extend(delay: number) {
    retryNotBeforeMono = Math.max(retryNotBeforeMono, clock.nowMono() + delay);
  }
  function checkCooldown() {
    lifetime.throwIfAborted();
    if (clock.nowMono() < retryNotBeforeMono) throw new ChannelError('unavailable');
  }

  // Recheck the server floor on every wake, including after an overlapping preflight.
  function schedule(due: number) {
    clearRetry();
    if (paused || !needed()) return;
    const delay = Math.max(due, retryNotBeforeMono) - clock.nowMono();
    if (delay <= 0) {
      void reconcile();
      return;
    }
    retry = timers
      .setTimeout(() => schedule(due), Math.min(MAX_TIMER_MS, Math.ceil(delay)))
      .unref();
  }

  function failed(failure: Failure) {
    if (lifetime.aborted) return;
    timers.clearTimeout(stable);
    clearRetry();
    policy = failure.policy;
    if (failure.retryAfterMs) extend(failure.retryAfterMs);
    // A failed background listing can no longer confirm the delivery allowlist.
    if (failure.phase === 'active_refresh' || policy === 'permanent')
      void listener?.close('refresh');
    if (policy === 'permanent') {
      paused = true;
      report(failure.phase, failure.reason);
      return;
    }
    failures++;
    lastFailure = clock.nowMono();
    const local =
      policy === 'quota'
        ? QUOTA_RETRY_MS
        : policy === 'reconnect'
          ? MIN_RETRY_MS
          : computeBackoffMs(failures, 0, runtime.random);
    const due = Math.max(lastFailure + local, retryNotBeforeMono);
    report(failure.phase, failure.reason, due - lastFailure);
    schedule(due);
  }

  function watchdog(reason?: ProbeReason) {
    if (paused || !needed()) return;
    if (listener) {
      if (!reason || listener.state() === 'closing' || listener.state() === 'closed') return;
      if (confirmed()) listener.probe(reason);
      else {
        void listener.close(reason);
        void reconcile();
      }
    } else if (retry) {
      if (reason && policy === 'transient' && clock.nowMono() >= retryNotBeforeMono)
        schedule(lastFailure + MIN_RETRY_MS);
    } else if (!pending) {
      failed({ phase: 'lifecycle', reason: 'listener_state_lost', policy: 'transient' });
    }
  }

  async function deliver(current: RealtimeListener, source: Binding, payload: unknown) {
    if (!confirmed(current) || !subscriptions.length || binding?.linked !== source.linked) return;
    const identity = triggerIdentity(payload);
    if (!identity) return report('publish', 'invalid_payload');
    if (
      identity.userId !== user ||
      identity.account !== source.linked ||
      !subscriptions.some((s) => s.id === identity.id)
    )
      return;
    const message = await normalizeTriggerPayload(source.sdk, payload);
    if (!confirmed(current)) return;
    if (!message) return report('publish', 'invalid_payload');
    const allowed = () =>
      confirmed(current) &&
      message.userId === user &&
      message.connectedAccountId === binding?.linked &&
      subscriptions.some((s) => s.id === message.id);
    if (!allowed()) return;
    const raw = z.json().safeParse(message.payload ?? {});
    if (!raw.success) return report('publish', 'invalid_payload');
    const preview = activityPreview(title(message.triggerSlug), raw.data);
    const timestamp = new Date(clock.nowWall()).toISOString();
    if (!allowed()) return;
    try {
      await host.publish({
        request_id: randomUUID(),
        timestamp,
        client: {
          os: 'cloud',
          app: id,
          detail: { trigger: message.triggerSlug, subscription: message.id },
        },
        body: { ...preview, raw: raw.data },
        decision_preview: { body: preview },
      });
      if (!allowed()) return;
      delivered = true;
      lastReceivedAt = timestamp;
      if (diagnostic?.phase === 'publish') report('publish');
    } catch {
      if (allowed()) report('publish', 'publish_failed');
    }
  }

  function open(source: Binding) {
    const current = createRealtimeListener(
      {
        generation: ++generation,
        expectedProjectId: source.project.id,
        headers: projectHeaders(source.project),
        apiBaseUrl: runtime.apiBaseUrl ?? api,
        ...(runtime.wsOrigin ? { wsOrigin: runtime.wsOrigin } : {}),
        ...(runtime.timeouts ? { timeouts: runtime.timeouts } : {}),
      },
      {
        onFailure: failed,
        onCancelStuck: () => report('lifecycle', 'cancel_stuck'),
        onChunkRejected: () => report('publish', 'invalid_payload'),
        onTrigger(payload) {
          const work = deliver(current, source, payload).catch(() => {
            if (confirmed(current)) report('publish', 'invalid_payload');
          });
          writes.add(work);
          void work.finally(() => writes.delete(work));
        },
      },
    );
    listener = current;
    delivered = false;
    void current.ready.then(
      () => {
        if (!confirmed(current)) return;
        clearRetry();
        report('subscription_ack');
        stable = timers
          .setTimeout(() => {
            if (confirmed(current)) failures = 0;
          }, STABLE_RESET_MS)
          .unref();
      },
      () => {
        // Failure is delivered once by onFailure. Intentional cancellation is silent.
      },
    );
    void current.closed.then(() => {
      if (listener === current) {
        timers.clearTimeout(stable);
        listener = undefined;
      }
    });
  }

  async function active(source: Binding, signal = lifetime) {
    try {
      return await list(
        source,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        checkCooldown,
      );
    } catch (error) {
      if (error instanceof RetryAfterError) extend(error.retryAfterMs);
      throw error;
    }
  }
  function invalidate() {
    configRevision++;
    refresh?.abort();
  }
  function empty() {
    clearRetry();
    timers.clearTimeout(stable);
    void listener?.close('empty');
    report('active_refresh');
  }

  function reconcile(): Promise<void> {
    const revision = configRevision;
    const previous = pending;
    const work = (async () => {
      await previous;
      if (!binding || revision !== configRevision || lifetime.aborted || paused) return;
      if (clock.nowMono() < retryNotBeforeMono) {
        schedule(retryNotBeforeMono);
        return;
      }
      const source = binding;
      refresh = new AbortController();
      try {
        const snapshot = await active(source, AbortSignal.any([lifetime, refresh.signal]));
        if (revision !== configRevision || lifetime.aborted) return;
        subscriptions = snapshot;
        discoveryConfirmed = true;
        if (!subscriptions.length) return empty();
        if (
          confirmed() &&
          diagnostic &&
          ['active_refresh', 'account_lookup'].includes(diagnostic.phase)
        )
          report('active_refresh');
        if (listener && (listener.state() === 'closing' || listener.state() === 'closed'))
          await listener.closed;
        if (!listener && !paused && !retry && revision === configRevision && !lifetime.aborted) {
          // A parallel preflight may have extended the server floor while we waited for exit.
          if (clock.nowMono() < retryNotBeforeMono) schedule(retryNotBeforeMono);
          else open(source);
        }
      } catch (error) {
        if (revision === configRevision && !lifetime.aborted)
          failed(classify(error, 'active_refresh'));
      } finally {
        refresh = undefined;
      }
    })();
    pending = work;
    void work.finally(() => {
      if (pending === work) pending = undefined;
    });
    return work;
  }

  function stop() {
    if (stopped) return stopped;
    shutdown.abort();
    clearRetry();
    timers.clearTimeout(stable);
    unsubscribe?.();
    const exit = listener?.close('stop');
    stopped = Promise.allSettled([exit, pending, ...writes]).then(() => {});
    return stopped;
  }
  host.signal.addEventListener('abort', stop, { once: true, signal: shutdown.signal });

  return {
    lifetime,
    stop,
    accountFailed(error: unknown) {
      const failure = classify(error, 'account_lookup');
      if (failure.policy === 'permanent') {
        invalidate();
        failed(failure);
      } else report(failure.phase, failure.reason);
    },
    start(source: Binding) {
      lifetime.throwIfAborted();
      invalidate();
      if (
        binding &&
        (binding.linked !== source.linked ||
          binding.project.userKey !== source.project.userKey ||
          binding.project.org !== source.project.org ||
          binding.project.id !== source.project.id)
      ) {
        void listener?.close('refresh');
        subscriptions = [];
      }
      discoveryConfirmed = false;
      binding = source;
      paused = false;
      unsubscribe ??= monitor.subscribe(watchdog);
      clearRetry();
      void reconcile();
    },
    async configure(
      change:
        | { action: 'subscribe'; create: () => Promise<unknown> }
        | { action: 'unsubscribe'; id: string },
    ) {
      if (!binding) throw new ChannelError('unsupported');
      const source = binding;
      const revision = configRevision;
      checkCooldown();
      if (change.action === 'unsubscribe') {
        const snapshot = await active(source).catch((error) => {
          const failure = classify(error, 'active_refresh');
          if (revision === configRevision && failure.policy === 'permanent') {
            invalidate();
            failed(failure);
          }
          throw error;
        });
        checkCooldown();
        if (revision !== configRevision) throw new ChannelError('unavailable');
        if (!snapshot.some((s) => s.id === change.id)) throw new ChannelError('invalid_input');
        await source.sdk.triggers.delete(change.id, { signal: lifetime });
        if (
          lifetime.aborted ||
          binding.linked !== source.linked ||
          binding.project.id !== source.project.id
        )
          return;
        subscriptions = (revision === configRevision ? snapshot : subscriptions).filter(
          (s) => s.id !== change.id,
        );
        if (revision === configRevision) discoveryConfirmed = true;
      } else {
        await change.create();
        if (
          lifetime.aborted ||
          binding.linked !== source.linked ||
          binding.project.id !== source.project.id
        )
          return;
        discoveryConfirmed = false;
      }
      invalidate();
      paused = false;
      clearRetry();
      if (!needed()) return empty();
      if (change.action === 'unsubscribe' && discoveryConfirmed && confirmed()) return;
      await reconcile();
    },
    settings(): ChannelSettings {
      return {
        subscriptions,
        listener:
          paused && !lifetime.aborted
            ? 'unavailable'
            : !needed()
              ? 'idle'
              : !confirmed()
                ? 'unavailable'
                : delivered
                  ? 'receiving'
                  : 'waiting',
        ...(lastReceivedAt ? { lastReceivedAt } : {}),
      };
    },
  };
}
