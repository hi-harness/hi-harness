import { performance, type EventLoopUtilization } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';

interface Action {
  name: string;
  startedAt: number;
  endedAt?: number;
  failed?: boolean;
  counts?: Readonly<Record<string, number>>;
  loopStart?: EventLoopUtilization;
  loopEnd?: EventLoopUtilization;
}
interface SqliteWork {
  queued: number;
  started?: number;
}
interface SqliteTotals {
  calls: number;
  queueMs: number;
  executeMs: number;
  pending: Set<SqliteWork>;
}
const current = new AsyncLocalStorage<{
  actions: Action[];
  transcript: Action[];
  prompt: Action[];
  sqlite: SqliteTotals;
}>();

// Keep the original connection queue. Attribute waiting to the caller, not the previous holder.
export function observeSqliteQueue<T>(tail: Promise<unknown>, work: () => Promise<T>): Promise<T> {
  const totals = current.getStore()?.sqlite;
  if (!totals) return tail.then(work);
  const entry: SqliteWork = { queued: performance.now() };
  totals.calls++;
  totals.pending.add(entry);
  return tail.then(async () => {
    entry.started = performance.now();
    totals.queueMs += entry.started - entry.queued;
    try {
      return await work();
    } finally {
      totals.executeMs += performance.now() - entry.started;
      totals.pending.delete(entry);
    }
  });
}

export function createPreparationTiming({ monitorLoop = false } = {}) {
  const actions: Action[] = [];
  const transcriptActions: Action[] = [];
  const promptActions: Action[] = [];
  const sqlite: SqliteTotals = { calls: 0, queueMs: 0, executeMs: 0, pending: new Set() };
  const resolution = 20;
  let lastTick = performance.now();
  let maxDelay = 0;
  const delayAt = (at: number) => Math.max(maxDelay, at - lastTick - resolution);
  const interval = monitorLoop
    ? setInterval(() => {
        const now = performance.now();
        maxDelay = delayAt(now);
        lastTick = now;
      }, resolution).unref()
    : undefined;
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      maxDelay = delayAt(performance.now());
      clearInterval(interval);
      stopped = true;
    },
    run<T>(work: () => T): T {
      return current.run(
        { actions, transcript: transcriptActions, prompt: promptActions, sqlite },
        work,
      );
    },
    describe(at: number): string {
      // Put the most specific active actions first. Keep the longest completed actions,
      // so a slow step remains visible after several short steps finish.
      const timedActions = [...actions, ...promptActions];
      const waiting = timedActions
        .filter((action) => action.endedAt === undefined)
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, 4);
      const ended = timedActions
        .filter((action) => action.endedAt !== undefined)
        .sort((a, b) => b.endedAt! - b.startedAt - (a.endedAt! - a.startedAt))
        .slice(0, 4);
      const summary =
        [...waiting, ...ended]
          .map(
            (action) =>
              `${action.name}=${Math.max(0, Math.round((action.endedAt ?? at) - action.startedAt))}ms(${action.endedAt === undefined ? '等待中' : action.failed ? '失败' : '完成'})`,
          )
          .join(' -> ') || '无子动作计时';
      const timeline = (
        prefix: string,
        baseName: string | undefined,
        stages = actions.filter((action) => action.name.startsWith(prefix)),
      ) => {
        if (!stages.length) return '';
        const base =
          actions.find((action) => action.name === baseName)?.startedAt ?? stages[0]!.startedAt;
        return stages
          .map((action) => {
            const counts = Object.entries(action.counts ?? {})
              .map(([k, v]) => k + '=' + v)
              .join(',');
            const state = action.endedAt === undefined ? '等待中' : action.failed ? '失败' : '完成';
            const offset = Math.round(action.startedAt - base);
            const duration = Math.round((action.endedAt ?? at) - action.startedAt);
            return `${action.name.slice(prefix.length)}@+${offset}ms=${duration}ms(${state})${counts ? '[' + counts + ']' : ''}`;
          })
          .join('，');
      };
      let queueMs = sqlite.queueMs;
      let executeMs = sqlite.executeMs;
      let waitingCount = 0;
      for (const entry of sqlite.pending) {
        if (entry.started === undefined) {
          queueMs += at - entry.queued;
          waitingCount++;
        } else executeMs += at - entry.started;
      }
      const database = sqlite.calls
        ? `\nSQLite calls=${sqlite.calls} queueMs=${Math.round(queueMs)} executeMs=${Math.round(executeMs)} waiting=${waitingCount} running=${sqlite.pending.size - waitingCount}`
        : '';
      const loopDelay = monitorLoop
        ? `\n准备期间事件循环 maxDelayMs=${Math.round(stopped ? maxDelay : delayAt(at))} resolutionMs=${resolution}`
        : '';
      const prompt = timeline('prompt.', undefined, promptActions);
      const transcript = timeline('transcript.', 'restore_transcript', transcriptActions);
      const compilation = timeline('compile.', 'context.compile_base');
      const placement = timeline('placement.', 'runtime.place_skills');
      const loopTime = (name: string) => {
        const action = actions.find((action) => action.name === name);
        if (!action?.loopStart) return '';
        const loop = action.loopEnd ?? performance.eventLoopUtilization(action.loopStart);
        return `；进程事件循环 active=${Math.round(loop.active)}ms idle=${Math.round(loop.idle)}ms`;
      };
      return (
        summary +
        (prompt ? '\nPrompt 插件计时：' + prompt : '') +
        (compilation ? '\n基础编译计时：' + compilation + loopTime('context.compile_base') : '') +
        (placement ? '\n技能放置计时：' + placement + loopTime('runtime.place_skills') : '') +
        (transcript ? '\n历史归档计时：' + transcript : '') +
        database +
        loopDelay
      );
    },
  };
}

export async function observePreparation<T>(
  name: string,
  work: () => Promise<T>,
  counts?: Readonly<Record<string, number>>,
): Promise<T> {
  const action = beginAction(name, counts);
  if (!action) return work();
  try {
    return await work();
  } catch (error) {
    action.failed = true;
    throw error;
  } finally {
    action.endedAt = performance.now();
    if (action.loopStart) action.loopEnd = performance.eventLoopUtilization(action.loopStart);
  }
}

function beginAction(name: string, counts?: Readonly<Record<string, number>>) {
  const store = current.getStore();
  if (!store) return undefined;
  const isPrompt = name.startsWith('prompt.');
  const actions = isPrompt
    ? store.prompt
    : name.startsWith('transcript.')
      ? store.transcript
      : store.actions;
  if (isPrompt && actions.length >= 24) {
    const oldestFinished = actions.findIndex((action) => action.endedAt !== undefined);
    if (oldestFinished === -1) return undefined;
    actions.splice(oldestFinished, 1);
  }
  if (
    actions.length >= 64 &&
    ((!name.startsWith('placement.') && name !== 'runtime.place_skills') || actions.length >= 96)
  )
    return undefined;
  const action: Action = { name, startedAt: performance.now(), ...(counts ? { counts } : {}) };
  if (name === 'context.compile_base' || name === 'runtime.place_skills')
    action.loopStart = performance.eventLoopUtilization();
  actions.push(action);
  return action;
}

export function observePreparationSync<T>(
  name: string,
  work: () => T,
  counts?: Readonly<Record<string, number>>,
): T {
  const action = beginAction(name, counts);
  if (!action) return work();
  try {
    return work();
  } catch (error) {
    action.failed = true;
    throw error;
  } finally {
    action.endedAt = performance.now();
  }
}
