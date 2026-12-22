import { useEffect, useRef, useState } from 'react';
import type { Schedule, GoalScheduleRun } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import { client } from '../../host/chat-client.js';
import { LoadingLabel } from '../../ui/loading.js';
import './schedule-runs.css';

export function ScheduleRuns({
  active = true,
  schedule,
  formatTime,
}: {
  active?: boolean;
  schedule: Schedule;
  formatTime(value: string, zone: string): string;
}) {
  type Cursor = string | undefined;
  const pages = useRef(new Map<Cursor, Map<string, GoalScheduleRun>>());
  const [runs, setRuns] = useState<readonly GoalScheduleRun[]>([]);
  const [next, setNext] = useState<string>();
  const [request, setRequest] = useState<{ cursor?: string | undefined }>({});
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const last = schedule.lastFiredAt;
  useEffect(() => {
    if (!active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const loaded = pages.current;
    async function refresh(cursors: Cursor[]) {
      try {
        for (const cursor of cursors) {
          const page = await client.goalScheduleRuns(schedule.scheduleId, cursor);
          if (!live) return;
          const records = loaded.get(cursor) ?? new Map<string, GoalScheduleRun>();
          for (const run of page.items) records.set(run.plannedAt, run);
          loaded.set(cursor, records);
          if (cursor === request.cursor) setNext(page.nextCursor);
        }
        const merged = new Map<string, GoalScheduleRun>();
        const pending: Cursor[] = [];
        for (const [cursor, records] of loaded) {
          for (const run of records.values()) merged.set(run.plannedAt, run);
          if (
            [...records.values()].some((run) =>
              ['queued', 'running', 'awaiting_approval'].includes(run.state),
            )
          )
            pending.push(cursor);
        }
        setRuns([...merged.values()].sort((a, b) => b.plannedAt.localeCompare(a.plannedAt)));
        setState('ready');
        if (pending.length) timer = setTimeout(() => void refresh(pending), 5000);
      } catch {
        if (live) setState('error');
      }
    }
    setState('loading');
    void refresh(request.cursor ? [undefined, request.cursor] : [undefined]);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, schedule.scheduleId, last, request]);
  return (
    <section className="schedule-detail-section schedule-runs">
      <h4>{t('settings.scheduleRuns.runs')}</h4>
      {state === 'ready' && !runs.length && !last && <p>{t('settings.scheduleRuns.emptyRuns')}</p>}
      {state === 'ready' &&
        last &&
        (!runs[0] || Date.parse(last) > Date.parse(runs[0].plannedAt)) && (
          <p>
            {formatTime(last, schedule.timezone)} · {t('settings.scheduleRuns.unconfirmed')}
          </p>
        )}
      {runs.map((run) => {
        const duration =
          run.startedAt && run.endedAt
            ? Date.parse(run.endedAt) - Date.parse(run.startedAt)
            : undefined;
        return (
          <details key={run.plannedAt}>
            <summary>
              <time dateTime={run.plannedAt}>{formatTime(run.plannedAt, schedule.timezone)}</time>
              <span data-state={run.state}>{t(`settings.scheduleRuns.${run.state}`)}</span>
            </summary>
            {run.startedAt && (
              <p>
                {t('settings.scheduleRuns.started')} {formatTime(run.startedAt, schedule.timezone)}
                {duration !== undefined &&
                  duration >= 0 &&
                  ' · ' +
                    t('settings.scheduleRuns.duration', {
                      seconds: Math.round(duration / 100) / 10,
                    })}
              </p>
            )}
            {run.failureReason && (
              <p>
                <code>{run.failureReason}</code>
              </p>
            )}
            {run.input && (
              <>
                <h5>{t('settings.scheduleRuns.input')}</h5>
                <p>{run.input}</p>
              </>
            )}
          </details>
        );
      })}
      {state === 'loading' ? (
        <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
      ) : state === 'error' ? (
        <div role="alert">
          {t('settings.scheduleRuns.runsUnavailable')}{' '}
          <button className="pill" onClick={() => setRequest({ ...request })}>
            {t('settings.schedules.retry')}
          </button>
        </div>
      ) : (
        next && (
          <button className="pill" onClick={() => setRequest({ cursor: next })}>
            {t('settings.scheduleRuns.olderRuns')}
          </button>
        )
      )}
    </section>
  );
}
