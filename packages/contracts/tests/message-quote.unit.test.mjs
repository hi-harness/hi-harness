import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canQuoteMessage,
  canUseMessageActions,
  MessageQuoteInputSchema,
} from '../dist/message-quote.js';

const messageId = '56c8873c-a7c3-4e65-bb2d-005fce6f140c';
const whole = { mode: 'message', messageId };
const first = { mode: 'selection', messageId, text: '保留七天' };
const second = { mode: 'selection', messageId, text: '每天备份', comment: '改成每周可以吗？' };
const source = { role: 'assistant', createdAt: '2026-12-17T10:00:00.000Z' };
const history = { id: 'sent', role: 'user', text: '', createdAt: '2026-12-17T10:01:00.000Z' };
const idle = { status: 'succeeded' };

test('U01 | two selections from one source keep the question on the second only', () => {
  const parsed = MessageQuoteInputSchema.array().parse([{ ...first }, { ...second }]);
  assert.deepEqual(parsed, [first, second]);
});

test('U02 | a whole-message request accepts a comment without a client-supplied body', () => {
  const input = { ...whole, comment: '比较两个方案。' };
  assert.deepEqual(MessageQuoteInputSchema.parse({ ...input }), input);
});

test('U03 | legacy unannotated whole and selection inputs keep their shape', () => {
  assert.deepEqual(MessageQuoteInputSchema.parse({ ...whole }), whole);
  assert.deepEqual(MessageQuoteInputSchema.parse({ ...first }), first);
});

test('U04 | a client cannot spoof the text, role or timestamp of a whole message', () => {
  for (const extra of [
    { text: 'replacement' },
    { role: 'assistant' },
    { createdAt: source.createdAt },
  ]) {
    assert.equal(MessageQuoteInputSchema.safeParse({ ...whole, ...extra }).success, false);
  }
});

test('U05 | a missing or empty selected excerpt is invalid even with a comment', () => {
  const { text, ...missing } = second;
  for (const input of [missing, { ...second, text: '' }]) {
    assert.equal(MessageQuoteInputSchema.safeParse(input).success, false);
  }
});

test('U06 | malformed comments do not get coerced to strings', () => {
  for (const comment of [false, 42, ['text'], { text: 'nested' }]) {
    assert.equal(MessageQuoteInputSchema.safeParse({ ...first, comment }).success, false);
  }
});

test('U07 | preserve selection formatting and multiline comments exactly', () => {
  const input = {
    ...first,
    text: '标题\n\n  缩进「😀」',
    comment: '怎样处理 "引号"？\n还有反斜杠 \\ 呢？',
  };
  assert.deepEqual(MessageQuoteInputSchema.parse({ ...input }), input);
});

test('U08 | selecting all visible text does not change the mode to message', () => {
  const full = { ...first, text: '保留七天。\n\n每天备份。' };
  assert.deepEqual(MessageQuoteInputSchema.parse({ ...full }), full);
});

test('U09 | a saved user message containing only quote snapshots can be quoted again', () => {
  const quotes = [
    { ...first, ...source },
    { ...second, ...source },
  ];
  assert.equal(canQuoteMessage({ ...history, quotes }, idle), true);
});

test('U10 | legacy quote fallback still works when the new history array is empty', () => {
  const quote = { ...first, ...source };
  assert.equal(canQuoteMessage({ ...history, quote, quotes: [] }, idle), true);
});

test('U11 | an empty history record without any snapshot is not a source', () => {
  assert.equal(canQuoteMessage({ ...history, quotes: [] }, idle), false);
});

test('U12 | a current unfinished reply is not a source, an earlier completed one is', () => {
  const chat = { status: 'running', runId: 'active' };
  const reply = { ...history, ...source, id: messageId, text: '每天备份。' };
  const current = { ...reply, runId: 'active' };
  assert.equal(canQuoteMessage(current, chat), false);
  assert.equal(canQuoteMessage({ ...reply, runId: 'earlier' }, chat), true);
  assert.equal(canQuoteMessage(current, { ...chat, status: 'succeeded' }), true);
  assert.equal(canUseMessageActions(current, chat), false);
});

test('a published speak message supports quoting, copy and speech while its run continues', () => {
  const reply = { ...history, ...source, id: messageId, text: '每天备份。' };
  const spoken = { ...reply, source: { kind: 'speak', conversationId: 'chat', runId: 'active' } };
  const running = { status: 'running', runId: 'active' };
  assert.equal(canUseMessageActions(spoken, running), true);
  assert.equal(canQuoteMessage(spoken, running), true);
  assert.equal(canQuoteMessage(spoken, { status: 'succeeded', runId: 'active' }), true);
});
