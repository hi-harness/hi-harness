import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileCalendar, identifyCalendarChange } from '../dist/calendar.js';
import { businessEvent } from '../dist/preferences.js';

test('主日历按组织补收，完整分页后才推进检查点，推送与查询复用变更标识', async () => {
  const day = 86_400_000,
    until = Date.parse('2026-11-19T20:28:00+08:00'),
    created = until - 5 * 60_000;
  let updated = created,
    summary = '新增日历测试',
    status = 'confirmed',
    mode = 'normal',
    details = 0;
  const org = (belongCorpId) => ({ sharedProperties: { belongCorpId } });
  const row = () => ({ id: 'same', summary, status, extendedProperties: org('A') });
  const events = [];
  const collect = (previous = null) =>
    reconcileCalendar({
      profile: 'A:me',
      corpId: 'A',
      until,
      startedAt: until - 2 * day,
      previous,
      progress() {},
      async publish(event) {
        events.push(event);
      },
      async run(args) {
        if (args[2] === 'get') {
          details++;
          return {
            success: true,
            result: {
              ...row(),
              createTime: new Date(created).toISOString(),
              updateTime: new Date(updated).toISOString(),
            },
          };
        }
        assert.ok(args.includes('--calendar-id=primary'));
        if (mode === 'missing') return { success: true, result: { events: [], hasMore: false } };
        if (!args.includes('--cursor=next'))
          return { success: true, result: { events: [row()], hasMore: true, nextCursor: 'next' } };
        if (mode === 'failure') throw new Error('page failed');
        return {
          success: true,
          result: {
            events: [{ id: 'foreign', extendedProperties: org('B') }],
            hasMore: mode === 'loop',
            nextCursor: 'next',
          },
        };
      },
    });
  mode = 'failure';
  await assert.rejects(collect(), /page failed/);
  mode = 'normal';
  let cp = await collect();
  assert.equal(events[0].request_id, events[1].request_id);
  const pushed = (kind, at, version) =>
    identifyCalendarChange(
      'A:me',
      businessEvent('calendar', 'A:me', {
        type: 'user_calendar_event_changed',
        event_id: 'delivery',
        biz_id: 'business-id',
        calendar_event_id: 'same',
        change_type: kind,
        timestamp: at,
      }),
      version,
    );
  assert.equal(events[1].request_id, pushed('eventCreated', created + 2000).request_id);
  const count = details;
  await collect(cp);
  assert.equal(details, count);
  updated += 15000;
  summary = '改期';
  cp = await collect(cp);
  assert.equal(events.at(-1).client.detail.event_type, 'eventUpdated');
  assert.equal(
    events.at(-1).request_id,
    pushed('eventUpdated', updated + 2100, updated).request_id,
  );
  mode = 'loop';
  await assert.rejects(collect(cp));
  mode = 'missing';
  let before = events.length;
  await collect(cp);
  assert.equal(events.length, before);
  mode = 'normal';
  status = 'cancelled';
  updated += 1000;
  await collect(cp);
  assert.equal(events.at(-1).request_id, pushed('eventCancelled', updated + 3000).request_id);
});
