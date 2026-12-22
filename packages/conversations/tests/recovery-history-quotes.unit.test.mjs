import assert from 'node:assert/strict';
import test from 'node:test';
import { recoveryHistory } from '../dist/recovery-history.js';

const source = {
  messageId: '56c8873c-a7c3-4e65-bb2d-005fce6f140c',
  role: 'assistant',
  mode: 'selection',
  createdAt: '2026-12-17T10:00:00.000Z',
};
const expected = [
  { ...source, text: '保留七天' },
  { ...source, text: '每天备份', comment: '改成每周可以吗？' },
];
const row = {
  conversationId: 'test-chat',
  messageId: 'sent',
  seq: 2,
  role: 'user',
  displayText: '',
  text: 'compiled test input',
  createdAt: '2026-12-17T10:01:00.000Z',
};

// Pages arrive newest first. Fixtures are separate from the expected values.
async function* pages(...batches) {
  for (const batch of batches) yield structuredClone(batch);
}

test('U13 | recovery across pages returns one ordered pair with the second comment intact', async () => {
  const previous = {
    ...row,
    seq: 1,
    messageId: source.messageId,
    role: 'assistant',
    text: '保留七天。\n\n每天备份。',
  };
  const latest = { ...row, seq: 3, messageId: 'next', text: '继续', displayText: '继续' };
  const result = await recoveryHistory(
    pages([latest], [previous, { ...row, quotes: expected }]),
    () => true,
    'next',
    2,
  );
  assert.deepEqual(
    result.messages.map((m) => m.messageId),
    [source.messageId, 'sent', 'next'],
  );
  assert.equal(result.messages[1].displayText, '');
  assert.deepEqual(result.messages[1].quotes, expected);
});

test('U14 | recovery keeps a quote-only trigger without inventing a comment or visible body', async () => {
  const result = await recoveryHistory(
    pages([{ ...row, quotes: [expected[0]] }]),
    () => true,
    'sent',
    1,
  );
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].messageId, 'sent');
  assert.equal(result.messages[0].displayText, '');
  assert.deepEqual(result.messages[0].quotes, [expected[0]]);
});

test('U15 | an older single quote survives history loading alongside a newer pair', async () => {
  const legacy = { ...row, seq: 1, messageId: 'old', quote: expected[0], displayText: '请解释' };
  const result = await recoveryHistory(
    pages([{ ...row, quotes: expected }], [legacy]),
    () => true,
    'sent',
    1,
  );
  assert.deepEqual(
    result.messages.map((m) => m.messageId),
    ['old', 'sent'],
  );
  assert.deepEqual(result.messages[0].quote, expected[0]);
  assert.equal(result.messages[0].displayText, '请解释');
  assert.deepEqual(result.messages[1].quotes, expected);
});
