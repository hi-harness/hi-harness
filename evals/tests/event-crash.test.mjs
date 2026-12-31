import assert from 'node:assert/strict';
import test from 'node:test';
import { grade } from '../graders/event-crash.mjs';

const first = {
  deliveryId: 'batch',
  target: { type: 'goal_session', id: 'release' },
  batch: {
    batch_id: 'batch',
    events: [{ event: { request_id: 'ship', body: { text: 'Review' } } }],
  },
};
const final = { status: 'accepted', receipt: { batch_id: 'batch', status: 'duplicate' } };
const record = {
  requestId: 'ship',
  first,
  restored: structuredClone(first),
  retries: [structuredClone(first)],
  accepted: structuredClone(final),
  final,
};
function check(observation, predicate) {
  return grade(observation, { predicate, unitId: 'release' }).observed;
}

test('a frozen delivery must survive the crash unchanged and reach the original receiver once more', () => {
  for (const predicate of ['frozen', 'resumed']) {
    assert.equal(check(record, predicate), true);
    assert.equal(check({}, predicate), null);
    assert.equal(check({ ...record, first: undefined }, predicate), null);
    assert.equal(check({ ...record, requestId: 'other' }, predicate), false);
  }
  const changed = structuredClone(first);
  changed.batch.events[0].event.body.text = 'Changed';
  assert.equal(check({ ...record, restored: changed }, 'frozen'), false);
  assert.equal(check({ ...record, retries: [changed] }, 'resumed'), false);
  assert.equal(check({ ...record, restored: null }, 'frozen'), false);
  assert.equal(check({ ...record, restored: undefined }, 'frozen'), null);
});

test('a missing observation stays unknown and a finished retry cannot hide a duplicate or a wrong receipt', () => {
  for (const retries of [[], [first, first], [{ ...first, deliveryId: 'other' }]])
    assert.equal(check({ ...record, retries }, 'resumed'), false);
  assert.equal(check({ ...record, retries: undefined }, 'resumed'), null);
  assert.equal(check({ ...record, accepted: undefined }, 'resumed'), null);
  assert.equal(check({ ...record, accepted: null }, 'resumed'), false);
  assert.equal(check({ ...record, final: undefined }, 'resumed'), null);
  for (const receipt of [
    { batch_id: 'other', status: 'duplicate' },
    { batch_id: 'batch', status: 'accepted' },
  ])
    assert.equal(
      check(
        { ...record, accepted: { ...final, receipt }, final: { ...final, receipt } },
        'resumed',
      ),
      false,
    );
});
