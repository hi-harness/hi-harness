import { networkInterfaces } from 'node:os';
import { Worker } from 'node:worker_threads';
import type { Failure, RealtimeState, WorkerEvent, WorkerOptions } from './realtime-protocol.js';
import { systemClock, type Clock } from './retry.js';

export type ProbeReason = 'resume' | 'network_change';
export type CloseReason = 'stop' | 'empty' | 'refresh' | ProbeReason;
export interface CloseResult {
  forced: boolean;
  failure?: Failure;
}
export interface RealtimeListener {
  readonly generation: number;
  readonly ready: Promise<void>;
  readonly closed: Promise<CloseResult>;
  state(): RealtimeState;
  probe(reason: ProbeReason): void;
  close(reason: CloseReason): Promise<CloseResult>;
}

interface ListenerCallbacks {
  onTrigger(payload: unknown): void;
  onChunkRejected(): void;
  onFailure(failure: Failure): void;
  onCancelStuck(): void;
}

export function createRealtimeListener(
  workerData: WorkerOptions,
  callbacks: ListenerCallbacks,
): RealtimeListener {
  const { generation, timeouts = {} } = workerData;
  let worker: Worker | undefined;
  let state: RealtimeState = 'credentials';
  let startup: NodeJS.Timeout | undefined;
  let grace: NodeJS.Timeout | undefined;
  let stuck: NodeJS.Timeout | undefined;
  const result: CloseResult = { forced: false };
  let confirm!: () => void;
  let reject!: (error: Error) => void;
  let resolve!: (result: CloseResult) => void;
  const ready = new Promise<void>((ok, fail) => {
    confirm = ok;
    reject = fail;
  });
  const closed = new Promise<CloseResult>((ok) => {
    resolve = ok;
  });
  const workerError = () =>
    close({ phase: 'lifecycle', reason: 'worker_error', policy: 'transient' });

  function close(failure?: Failure, alreadyExited = false) {
    if (state === 'closing' || state === 'closed') return closed;
    state = 'closing';
    clearTimeout(startup);
    reject(new Error(failure?.reason ?? 'closed'));
    if (worker && !alreadyExited) {
      try {
        worker.postMessage({ type: 'close' });
      } catch {
        // The Worker may already be terminating.
      }
      grace = setTimeout(() => {
        result.forced = true;
        void worker!.terminate().catch(() => {
          // Only exit releases the barrier, even if termination rejects.
        });
      }, timeouts.gracefulCloseMs ?? 1_000).unref();
      stuck = setTimeout(() => callbacks.onCancelStuck(), timeouts.cancelStuckMs ?? 30_000).unref();
    }
    if (failure) {
      result.failure = failure;
      callbacks.onFailure(failure);
    }
    return closed;
  }

  function exited() {
    clearTimeout(startup);
    clearTimeout(grace);
    clearTimeout(stuck);
    if (state !== 'closing')
      close({ phase: 'lifecycle', reason: 'worker_error', policy: 'transient' }, true);
    state = 'closed';
    resolve(result);
  }

  function receive(message: WorkerEvent) {
    if (message.generation !== generation || state === 'closing' || state === 'closed') return;
    clearTimeout(startup);
    switch (message.type) {
      case 'state':
        state = message.state;
        break;
      case 'subscribed':
        state = 'subscribed';
        confirm();
        break;
      case 'trigger':
        if (state === 'subscribed' || state === 'probing') callbacks.onTrigger(message.payload);
        break;
      case 'chunk_rejected':
        callbacks.onChunkRejected();
        break;
      case 'failed':
        close(message);
        break;
    }
  }
  try {
    worker = new Worker(new URL('./realtime-worker.js', import.meta.url), { workerData });
    startup = setTimeout(workerError, timeouts.startupTimeoutMs ?? 15_000).unref();
    worker.on('message', receive);
    worker.on('messageerror', workerError);
    worker.on('error', workerError);
    worker.once('exit', exited);
  } catch {
    // Let the owner install the synchronous handle before reporting startup failure.
    queueMicrotask(exited);
  }
  return {
    generation,
    ready,
    closed,
    state: () => state,
    probe() {
      if (state !== 'subscribed') return;
      state = 'probing';
      worker!.postMessage({ type: 'probe' });
    },
    close: () => close(),
  };
}

export interface MonitorOptions {
  timers?: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'>;
  clock?: Clock;
  intervalMs?: number;
  networkInterfaces?: typeof networkInterfaces;
}

export function createEnvironmentMonitor(options: MonitorOptions = {}) {
  const {
    clock = systemClock,
    timers = globalThis,
    intervalMs = 15_000,
    networkInterfaces: read = networkInterfaces,
  } = options;
  const subscribers = new Set<(reason?: ProbeReason) => void>();
  let interval: NodeJS.Timeout | undefined;
  let wall: number;
  let mono: number;
  let previous: string | undefined;
  function fingerprint() {
    try {
      return Object.entries(read())
        .flatMap(([name, addresses]) =>
          (addresses ?? [])
            .filter(
              ({ internal, address }) => !internal && !address.toLowerCase().startsWith('fe80:'),
            )
            .map(({ address }) => JSON.stringify([name, address])),
        )
        .sort()
        .join(',');
    } catch {
      return previous;
    }
  }
  function tick() {
    const nowWall = clock.nowWall();
    const nowMono = clock.nowMono();
    const wallDelta = nowWall - wall;
    const monoDelta = nowMono - mono;
    const current = fingerprint();
    const resumed =
      Math.abs(wallDelta - monoDelta) > 10_000 ||
      wallDelta > intervalMs + 15_000 ||
      monoDelta > intervalMs + 15_000;
    const changed = previous !== undefined && previous !== current;
    wall = nowWall;
    mono = nowMono;
    previous = current;
    for (const subscriber of subscribers)
      subscriber(resumed ? 'resume' : changed ? 'network_change' : undefined);
  }
  function stop() {
    timers.clearInterval(interval);
    interval = undefined;
    subscribers.clear();
  }
  return {
    subscribe(subscriber: (reason?: ProbeReason) => void) {
      if (!interval) {
        wall = clock.nowWall();
        mono = clock.nowMono();
        previous = fingerprint();
        interval = timers.setInterval(tick, intervalMs).unref();
      }
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
        if (!subscribers.size) stop();
      };
    },
    stop,
  };
}
