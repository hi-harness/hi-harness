import { resolveTaskTime } from '@hh/contracts';

const dayMs = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
function dayAt(now: number, timezone: string): number {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  const parts = formatter.formatToParts(now);
  const get = (kind: string) => Number(parts.find((p) => p.type === kind)!.value);
  return Date.UTC(get('year'), get('month') - 1, get('day'));
}
function clockOn(day: number, time: string, timezone: string): number {
  return Date.parse(
    resolveTaskTime({ date: new Date(day).toISOString().slice(0, 10), time, timezone }),
  );
}

/** Local calendar boundaries, including 23/25-hour DST days. */
export function budgetCycleAt(
  now: number,
  timezone: string,
  resetTime = '08:00',
): { start: number; end: number } {
  let day = dayAt(now, timezone);
  if (clockOn(day, resetTime, timezone) > now) day -= dayMs;
  return {
    start: clockOn(day, resetTime, timezone),
    end: clockOn(day + dayMs, resetTime, timezone),
  };
}

/** Work hours carry weight 1; night hours carry weight 0.25, integrated in elapsed time. */
export function budgetTimeProgress(
  start: number,
  end: number,
  now: number,
  timezone: string,
): number {
  const weighted = (until: number) => {
    let value = (until - start) * 0.25;
    for (let day = dayAt(start, timezone); day <= dayAt(until, timezone); day += dayMs) {
      value +=
        Math.max(
          0,
          Math.min(until, clockOn(day, '20:00', timezone)) -
            Math.max(start, clockOn(day, '08:00', timezone)),
        ) * 0.75;
    }
    return value;
  };
  return weighted(Math.max(start, Math.min(now, end))) / weighted(end);
}
