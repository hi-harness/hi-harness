import { CronDate, CronExpressionParser } from 'cron-parser';
import { ApplicationError, type ScheduleFields } from '@hh/contracts';

const dayMs = 86_400_000;

function nearOffsetChange(at: number, timezone: string): boolean {
  return (
    new CronDate(at - dayMs, timezone).getUTCOffset() !==
    new CronDate(at + dayMs, timezone).getUTCOffset()
  );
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
  // A reverse lookup only positions the cursor. Near an offset change, start before
  // the transition so forward iteration applies the same rules as normal scheduling.
  const seekAt = nearOffsetChange(through, timezone) ? through - 2 * dayMs : through;
  const candidate =
    seekAt > anchor
      ? Math.max(
          anchor,
          parse(seekAt + 1)
            .prev()
            .getTime(),
        )
      : anchor;
  const start =
    candidate > anchor && nearOffsetChange(candidate, timezone)
      ? Math.max(anchor, candidate - 2 * dayMs)
      : candidate;
  let latest = start === candidate ? candidate : anchor;
  const cron = parse(start);
  for (let next = cron.next().getTime(); next <= through; next = cron.next().getTime()) {
    latest = next;
  }
  return new Date(latest).toISOString();
}
