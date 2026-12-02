import assert from 'node:assert/strict';
import test from 'node:test';
import { recoveryHistory, recoveryMessageLimit } from '../dist/recovery-history.js';

const message = (seq, fields = {}) => ({
  seq,
  messageId: String(seq),
  role: 'assistant',
  ...fields,
});
async function* pages(...rows) {
  yield* rows;
}

test('resuming a session loads eligible messages in chronological order across backwards pages', async () => {
  const result = await recoveryHistory(
    pages([message(3), message(4)], [message(1), message(2)]),
    (m) => m.seq !== 2,
    '4',
    3,
  );
  assert.deepEqual(
    result.messages.map((m) => m.seq),
    [1, 3, 4],
  );
  assert.equal(result.truncated, false);
});

test('a pending external input and the trigger survive the consumed-history limit', async () => {
  const oldSource = message(2, { origin: 'event' });
  const trigger = message(3);
  const recent = Array.from({ length: recoveryMessageLimit + 2 }, (_, i) => message(i + 4));
  const result = await recoveryHistory(
    pages(recent, [message(1), oldSource, trigger]),
    () => true,
    '3',
    1,
  );
  assert.equal(result.truncated, true);
  assert.deepEqual(result.messages.slice(0, 2), [oldSource, trigger]);
  assert.equal(result.messages.length, recoveryMessageLimit + 2);
});
