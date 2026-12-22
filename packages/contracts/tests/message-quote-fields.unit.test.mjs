import assert from 'node:assert/strict';
import test from 'node:test';
import * as quotes from '../dist/message-quote.js';

const messageId = '56c8873c-a7c3-4e65-bb2d-005fce6f140c';
const first = { mode: 'selection', messageId, text: '保留七天' };
const second = { mode: 'selection', messageId, text: '每天备份', comment: '改成每周可以吗？' };
const whole = { mode: 'message', messageId };
const snapshot = { role: 'assistant', createdAt: '2026-12-17T10:00:00.000Z' };
const a = { ...first, ...snapshot };
const b = { ...second, ...snapshot };

test('receive both request generations independently, including no quotes', () => {
  const schema = quotes.MessageQuoteRequestSchema;
  assert.deepEqual(schema.parse({ quote: first }), [first]);
  assert.deepEqual(schema.parse({ quotes: [whole, second] }), [whole, second]);
  assert.deepEqual(schema.parse({}), []);
  assert.deepEqual(schema.parse({ quotes: [] }), []);
});

test('reject both fields in one request, even when the list is empty', () => {
  for (const list of [[], [first], [second]]) {
    assert.equal(
      quotes.MessageQuoteRequestSchema.safeParse({ quote: first, quotes: list }).success,
      false,
    );
  }
});

test('retain intentional repeats and omit only whitespace comments', () => {
  const input = Array.from({ length: 12 }, (_, i) => ({ ...first, comment: 'question ' + i }));
  input.push({ ...first, comment: ' \n ' }, { ...first, comment: ' \n ' });
  assert.deepEqual(quotes.MessageQuoteRequestSchema.parse({ quotes: structuredClone(input) }), [
    ...input.slice(0, 12),
    first,
    first,
  ]);
});

test('invalid excerpt lengths have a schema path but expose only the common request error', () => {
  for (const text of ['', 'x'.repeat(32_001)]) {
    const fields = { quotes: [first, { ...second, text }] };
    const result = quotes.MessageQuoteRequestSchema.safeParse(fields);
    assert.equal(result.success, false);
    assert.deepEqual(result.error.issues[0].path.slice(0, 2), ['quotes', 1]);
    assert.throws(() => quotes.parseMessageQuoteFields(fields), { code: 'invalid_request' });
  }
});

test('read mixed generations one message at a time without merging different turns', () => {
  const rows = [{ id: 'one', quote: a }, { id: 'two', quotes: [a, b] }, { id: 'three' }];
  const before = structuredClone(rows);
  assert.deepEqual(
    rows.map((row) => quotes.readMessageQuotes(row)),
    [[a], [a, b], []],
  );
  assert.deepEqual(rows, before);
});

test('read only one history representation without deduplicating list entries', () => {
  assert.deepEqual(quotes.readMessageQuotes({ quote: a, quotes: [a, b, a] }), [a, b, a]);
  assert.deepEqual(quotes.readMessageQuotes({ quote: a, quotes: [b] }), [b]);
  assert.deepEqual(quotes.readMessageQuotes({ quote: a, quotes: [] }), [a]);
  assert.deepEqual(quotes.readMessageQuotes({ quotes: [] }), []);
});
