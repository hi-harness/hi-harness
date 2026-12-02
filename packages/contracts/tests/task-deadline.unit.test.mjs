import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatTaskTime,
  resolveTaskTime,
  taskTimeState,
  taskOverdueWindowDays,
} from '../dist/index.js';

const timezone = 'Asia/Shanghai';
const now = Date.parse('2026-11-11T10:00:00+08:00');
const at = (date, time) => resolveTaskTime({ date, time, timezone });

test('task time resolves day-only input to 15:00 and keeps explicit clock and zone', () => {
  assert.equal(at('2026-11-13'), '2026-11-13T15:00:00+08:00');
  assert.equal(at('2026-11-13', '09:30'), '2026-11-13T09:30:00+08:00');
  assert.equal(formatTaskTime('2026-11-13T09:30:00+08:00', timezone), '11-13 09:30');
  assert.throws(() => resolveTaskTime({ date: '2026-11-13', timezone: 'Bad/Zone' }), RangeError);
});

test('a spring-forward gap lands on the first valid local time', () => {
  assert.equal(
    resolveTaskTime({ date: '2026-03-08', time: '02:30', timezone: 'America/New_York' }),
    '2026-03-08T03:30:00-04:00',
  );
  assert.equal(
    resolveTaskTime({ date: '2026-03-29', time: '02:30', timezone: 'Europe/Berlin' }),
    '2026-03-29T03:30:00+02:00',
  );
});

test('task time buckets follow deadline first, then check point', () => {
  const state = (checkAt, dueAt) => taskTimeState({ checkAt, dueAt }, now, timezone);
  assert.equal(state(null, at('2026-11-08')).bucket, 'overdue');
  assert.equal(
    state(null, at('2026-11-01')).longOverdue,
    true,
    `overdue beyond ${taskOverdueWindowDays} days stops being listed`,
  );
  assert.equal(state(at('2026-11-09'), at('2026-11-20')).bucket, 'checkDue');
  assert.equal(state(null, at('2026-11-11')).bucket, 'dueToday');
  assert.equal(state(at('2026-11-11'), null).bucket, 'checkToday');
  assert.equal(state(at('2026-11-11', '15:00'), null).bucket, 'checkToday');
  assert.equal(state(null, at('2026-11-13')).bucket, 'soon');
  assert.equal(state(null, at('2026-11-25')).bucket, 'later');
  // 较早的警戒线决定进入提醒窗口的时机，不能被更远的死线掩盖。
  assert.equal(state(at('2026-11-13'), at('2026-12-20')).bucket, 'soon');
  // 只有警戒线的任务同样会过点，超过窗口后只计数。
  assert.equal(state(at('2026-10-01'), null).longOverdue, true);
  // 但死线临近时不能因为警戒线旧就把任务藏起来。
  assert.equal(state(at('2026-10-01'), at('2026-11-12')).longOverdue, false);
  assert.equal(state(at('2026-10-01'), at('2026-11-12')).bucket, 'checkDue');
  assert.deepEqual(state(null, null), { bucket: 'later', longOverdue: false, at: null });
});
