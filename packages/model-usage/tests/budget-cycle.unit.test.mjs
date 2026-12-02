import assert from 'node:assert/strict';
import test from 'node:test';
import { budgetCycleAt, budgetTimeProgress } from '../dist/budget-time.js';

test('the local budget resets at the exact configured minute', () => {
  const midnight = Date.parse('2026-11-25T00:00:00Z');
  const before = budgetCycleAt(midnight - 1, 'Asia/Shanghai');
  const current = budgetCycleAt(midnight, 'Asia/Shanghai');
  assert.equal(before.end, midnight);
  assert.equal(current.start, midnight);
  assert.equal(current.end, Date.parse('2026-11-26T00:00:00Z'));
});

test('a daylight-saving change produces a continuous local budget cycle', () => {
  for (const [start, end] of [
    ['2026-03-07T13:00:00Z', '2026-03-08T12:00:00Z'],
    ['2026-10-31T12:00:00Z', '2026-11-01T13:00:00Z'],
  ]) {
    const cycle = budgetCycleAt(Date.parse(start), 'America/New_York');
    assert.deepEqual(cycle, { start: Date.parse(start), end: Date.parse(end) });
    assert.equal(budgetCycleAt(cycle.end, 'America/New_York').start, cycle.end);
  }
});

test('weighted progress counts daytime fully and clamps readings outside the cycle', () => {
  const start = Date.parse('2026-11-25T08:00:00Z');
  const end = Date.parse('2026-11-26T08:00:00Z');
  const progress = (time) => budgetTimeProgress(start, end, time, 'UTC');
  assert.equal(progress(Date.parse('2026-11-25T20:00:00Z')), 12 / 15);
  assert.equal(progress(start - 1), 0);
  assert.equal(progress(end + 1), 1);
});
