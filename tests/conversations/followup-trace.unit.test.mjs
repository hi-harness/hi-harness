import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gradeFollowup } from './followup-trace.mjs';

const result = { id: 'r1', text: 'GMV_NET is gross GMV minus cancellations and refunds.' };
function observations() {
  return ['request', 'distractor', 'confirmation', 'replay'].map((phase, i) => ({
    phase,
    tasks: [{ taskId: 'target', state: i < 2 ? 'open' : 'done' }],
    replies: i < 2 ? [] : [result],
  }));
}

test('the same delivery in two snapshots counts once', () => {
  assert.deepEqual(gradeFollowup(observations()), []);
});

test('a similar metric must not close the task or trigger a result', () => {
  const trace = observations();
  trace[1].tasks[0].state = 'done';
  trace[1].replies.push(result);
  assert.deepEqual(gradeFollowup(trace), [
    'distractor: wrong task state',
    'distractor: unexpected result count 1',
  ]);
});

test('a replacement task, late delivery and replayed notification fail independently', () => {
  const trace = observations();
  trace[2].tasks[0].taskId = 'other';
  trace[2].replies = [];
  trace[3].replies.push({ ...result, id: 'r2' });
  assert.deepEqual(gradeFollowup(trace), [
    'confirmation: task replaced, missing or duplicated',
    'confirmation: unexpected result count 0',
    'replay: unexpected result count 2',
  ]);
});

test('a missing observation cannot pass', () => {
  assert.deepEqual(gradeFollowup(observations().slice(1)), [
    'missing or out-of-order observations',
  ]);
});

test('valid snapshots cannot pass if confirmation precedes the distractor', () => {
  const [request, distractor, confirmation, replay] = observations();
  assert.deepEqual(gradeFollowup([request, confirmation, distractor, replay]), [
    'missing or out-of-order observations',
  ]);
});

test('replay must preserve the visible result and its delivery id', () => {
  const trace = observations();
  trace[3].replies = [];
  assert.deepEqual(gradeFollowup(trace), ['replay: unexpected result count 0']);
  trace[3].replies = [{ ...result, id: 'replacement' }];
  assert.deepEqual(gradeFollowup(trace), ['replay: result id changed']);
});

test('a matching definition for the wrong metric is not evidence', () => {
  const trace = observations();
  trace[2].replies = [
    { id: 'other', text: 'GMV_GROSS is gross GMV minus cancellations and refunds.' },
  ];
  assert.deepEqual(gradeFollowup(trace), ['confirmation: unexpected result count 0']);
});
