import assert from 'node:assert/strict';
import test from 'node:test';
import { CronExpression } from 'cron-parser';
import { latestFire, nextFire } from '../dist/time.js';

test('after downtime an interval selects the last due occurrence and keeps its original phase', () => {
  const plan = { timezone: 'UTC', rule: { kind: 'interval', seconds: 60 } };
  const anchor = Date.parse('2026-06-01T09:00:10Z');
  const resumed = Date.parse('2026-06-01T09:07:30Z');
  assert.equal(latestFire(plan, resumed, 'plan', anchor), '2026-06-01T09:07:10.000Z');
  assert.equal(nextFire(plan, resumed, 'plan', anchor), '2026-06-01T09:08:10.000Z');
});

test('a daily schedule keeps its local hour when daylight saving time begins', () => {
  const plan = { timezone: 'America/New_York', rule: { kind: 'cron', expression: '0 9 * * *' } };
  const saturday = Date.parse('2026-03-07T14:00:00Z');
  assert.equal(nextFire(plan, saturday, 'plan'), '2026-03-08T13:00:00.000Z');
});

test('a minutely schedule coalesces catch-up without replaying days of occurrences', (t) => {
  const plan = {
    timezone: 'America/New_York',
    rule: { kind: 'cron', expression: '* * * * *' },
  };
  const next = t.mock.method(CronExpression.prototype, 'next');
  const latest = latestFire(
    plan,
    Date.parse('2026-11-01T06:30:20Z'),
    'plan',
    Date.parse('2026-10-28T00:00:00Z'),
  );
  assert.equal(latest, '2026-11-01T06:30:00.000Z');
  assert.ok(next.mock.callCount() <= 122, `Unexpected calls to next(): ${next.mock.callCount()}`);
});
