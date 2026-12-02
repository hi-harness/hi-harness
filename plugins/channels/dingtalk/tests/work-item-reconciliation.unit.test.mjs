import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileApproval, reconcileTodo } from '../dist/work-items.js';
import { businessEvent, subscriptions } from '../dist/preferences.js';
const base = 1_800_000_000_000;
function scan(group, run, selected = Object.keys(subscriptions[group])) {
  const events = [];
  return {
    events,
    options: {
      profile: 'org:me',
      userId: 'me',
      since: base,
      until: base + 10_000,
      selected,
      progress() {},
      run,
      publish: async (e) => {
        events.push(e);
      },
    },
  };
}
const success = (result) => ({ success: true, result });

test('待办按业务版本补收，跨页或跨状态重复任务只读一次，删除须有明确推送', async () => {
  const t = {
    taskId: 't',
    subject: 'fixture',
    createdTime: base - 3000,
    modifiedTime: base + 1,
    isDone: true,
  };
  let details = 0;
  const { options, events } = scan('todo', async (args) => {
    if (args[2] === 'get') {
      details++;
      return success({ todoDetailModel: t });
    }
    const next = args.includes('--page=2');
    assert.ok(!args.includes('--query-all'));
    return success({ todoCards: next ? [] : [t], hasMore: !next });
  });
  await reconcileTodo(options);
  assert.equal(details, 1);
  assert.equal(events.length, 1);
  const change = events[0];
  assert.equal(change.body.status, 'completed');
  const update = (profile, at) =>
    businessEvent('todo', profile, {
      type: 'user_todo_task_update',
      event_id: 'transport',
      timestamp: base + 9000,
      task_id: 't',
      update_time: at,
    });
  assert.equal(change.request_id, update(options.profile, t.modifiedTime).request_id);
  assert.notEqual(change.request_id, update(options.profile, t.modifiedTime + 1).request_id);
  assert.notEqual(change.request_id, update('other:me', t.modifiedTime).request_id);
  options.selected = ['user_todo_task_delete'];
  options.run = () => assert.fail('仅订阅删除无需查询');
  await reconcileTodo(options);
  assert.equal(events.length, 1);
  options.selected = ['user_todo_task_create'];
  options.run = async () => success({ todoCards: [t], hasMore: true });
  await assert.rejects(reconcileTodo(options), { code: 'unavailable' });
});

test('审批按当前用户的四种角色和发生时间还原，七类业务键与推送一致', async () => {
  const instance = 'i';
  const row = { processInstanceId: instance, title: 'fixture' };
  const task = {
    taskId: 'mine',
    userId: 'me',
    createTime: base + 2,
    finishTime: base + 5,
    result: 'AGREE',
  };
  const { options, events } = scan('oa', async (args) => {
    if (args[2].startsWith('list-')) assert.ok(args.includes('--limit=20'));
    switch (args[2]) {
      case 'list-submitted':
        return success({
          values: [
            { ...row, status: 'COMPLETED', createTime: base, finishTime: base + 8 },
            {
              ...row,
              processInstanceId: 'revoked',
              status: 'TERMINATED',
              createTime: base - 5,
              finishTime: base + 7,
            },
          ],
          hasMore: false,
        });
      case 'list-cc':
        return success({ values: [{ ...row, ccTime: base + 3 }], hasMore: false });
      case 'list-executed':
        return success({ values: [{ ...row, taskId: 'mine' }], hasMore: false });
      case 'list-pending':
        return success({ values: [] });
      case 'detail':
        return success({
          processInstanceId: instance,
          tasks: [
            task,
            { ...task, taskId: 'transfer', result: '', status: 'COMPLETED' },
            { ...task, taskId: 'foreign', userId: 'other' },
          ],
        });
      case 'records':
        return success({
          values: [
            {
              taskId: 'transfer',
              operationType: 'REDIRECT_TASK',
              operationTime: base + 5,
              userId: 'me',
            },
          ],
        });
      default:
        assert.fail(args.join(' '));
    }
  });
  await reconcileApproval(options);
  assert.deepEqual(
    new Set(events.map((e) => e.client.detail.event_type)),
    new Set(Object.keys(subscriptions.oa)),
  );
  assert.ok(events.every((e) => e.client.detail.task_id !== 'foreign'));
  assert.deepEqual(
    events
      .filter((e) => e.client.detail.task_id === 'transfer')
      .map((e) => e.client.detail.event_type),
    ['user_oa_approval_task_created', 'user_oa_approval_task_redirected'],
  );
  for (const e of events) {
    const x = e.client.detail;
    const push = businessEvent('oa', options.profile, {
      type: x.event_type,
      event_id: 'stream',
      timestamp: base + 10000,
      process_instance_id: x.process_instance_id,
      task_id: x.task_id,
      cc_time: Date.parse(e.timestamp),
    });
    assert.equal(push.request_id, e.request_id);
  }
  const partial = scan(
    'oa',
    async (args) => {
      assert.ok(args.includes('list-cc'));
      return success({
        values: [
          { ...row, ccTime: base - 1 },
          { ...row, ccTime: base + 1 },
        ],
        hasMore: false,
      });
    },
    ['user_oa_approval_instance_cc'],
  );
  await reconcileApproval(partial.options);
  assert.equal(partial.events.length, 1);
  assert.equal(partial.events[0].timestamp, new Date(base + 1).toISOString());
});
