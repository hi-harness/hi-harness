import { CronDate, CronExpressionParser } from 'cron-parser';
import { ApplicationError, type ScheduleFields } from '@hi-harness/contracts';

const dayMs = 86_400_000;

function transitionWindow(at: number, timezone: string) {
  const offset = (time: number) => new CronDate(time, timezone).getUTCOffset();
  let before = at - dayMs;
  let after = at + dayMs;
  const previous = offset(before);
  const current = offset(after);
  if (previous === current) return;

  // Locate the offset change without iterating cron occurrences.
  while (after - before > 1) {
    const middle = before + Math.floor((after - before) / 2);
    if (offset(middle) === previous) before = middle;
    else after = middle;
  }
  const shift = Math.abs(current - previous) * 60_000;
  return {
    start: current < previous ? after - shift : after,
    end: after + shift,
  };
}

/** Calculate strictly after the cursor. Interval cursors preserve their original phase. */
export function nextFire(
  fields: ScheduleFields,
  after: number,
  seed: string,
  anchor = after,
): string | null {
  const { rule, timezone } = fields;
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    if (rule.kind === 'once') {
      const at = Date.parse(rule.at);
      return at > after ? new Date(at).toISOString() : null;
    }
    if (rule.kind === 'interval') {
      const period = rule.seconds * 1000;
      return new Date(anchor + (Math.floor((after - anchor) / period) + 1) * period).toISOString();
    }
    return CronExpressionParser.parse(rule.expression, {
      currentDate: new Date(after),
      tz: timezone,
      hashSeed: seed,
    })
      .next()
      .toISOString();
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid schedule rule or timezone');
  }
}

/** Coalesce unclaimed periods to the latest due occurrence without replaying the backlog. */
export function latestFire(
  fields: ScheduleFields,
  through: number,
  seed: string,
  anchor: number,
): string {
  const { rule, timezone } = fields;
  if (rule.kind === 'once') return new Date(anchor).toISOString();
  if (rule.kind === 'interval') {
    const period = rule.seconds * 1000;
    return new Date(anchor + Math.floor((through - anchor) / period) * period).toISOString();
  }
  const parse = (at: number) =>
    CronExpressionParser.parse(rule.expression, {
      currentDate: new Date(at),
      tz: timezone,
      hashSeed: seed,
    });
  const candidate = Math.max(
    anchor,
    parse(through + 1)
      .prev()
      .getTime(),
  );
  const window = transitionWindow(candidate, timezone);
  let start = candidate;
  let latest = candidate;
  if (window && candidate > anchor && candidate >= window.start && candidate < window.end) {
    // Replay only the affected interval, with the stored occurrence as the lower bound.
    start = Math.max(anchor, window.start - 1000);
    latest = start === anchor ? anchor : Math.max(anchor, parse(window.start).prev().getTime());
  }
  const cron = parse(start);
  for (let next = cron.next().getTime(); next <= through; next = cron.next().getTime()) {
    latest = next;
  }
  return new Date(latest).toISOString();
}
