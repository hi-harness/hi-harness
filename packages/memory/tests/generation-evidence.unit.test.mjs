import assert from 'node:assert/strict';
import test from 'node:test';
import { groundQuote } from '../dist/generation-evidence.js';

test('quotes retyped with ASCII punctuation or another letter case map back to the verbatim source', () => {
  const source = '老板问：“RSI（递归式自我改进）的定义是什么？”同事回复：详见周六分享。';
  assert.deepEqual(groundQuote('rsi(递归式自我改进)的定义是什么?', source)?.quotes, [
    'RSI（递归式自我改进）的定义是什么？',
  ]);
  assert.deepEqual(groundQuote('同事回复:详见周六分享.', source)?.quotes, [
    '同事回复：详见周六分享。',
  ]);
  assert.equal(groundQuote('完全不存在的伪造引文', source), undefined);
});

test('complete citations require distinct passages in source order', () => {
  const source = '先用中文。想好了，改用英文。先用中文.';
  assert.deepEqual(groundQuote('先用中文...改用英文.', source), {
    quotes: ['先用中文', '改用英文。'],
    complete: true,
  });
  assert.deepEqual(groundQuote('先用中文.…改用英文.', source), {
    quotes: ['先用中文。', '改用英文。'],
    complete: true,
  });
  assert.deepEqual(groundQuote('先用中文。…没有这句…改用英文。', source), {
    quotes: ['先用中文。', '改用英文。'],
    complete: false,
  });
  assert.equal(groundQuote('改用英文。…先用中文。', '先用中文。改用英文。')?.complete, false);
  assert.equal(groundQuote('改用英文。…改用英文。', source)?.complete, false);
});
