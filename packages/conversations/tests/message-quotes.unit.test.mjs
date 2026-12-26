import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMessageQuotes, resolveMessageQuotes } from '../dist/message-quotes.js';

const first = { id: 'a', role: 'user', text: 'first line', createdAt: '2026-01-01' };
const second = { id: 'b', role: 'assistant', text: 'second line', createdAt: '2026-01-02' };
const whole = { mode: 'message', messageId: 'a' };
const selection = { mode: 'selection', messageId: 'b', text: 'line', comment: 'Why?' };

test('V2 keeps comments with their quotes and substitutes user content only once', async () => {
  const a = { ...whole, role: first.role, createdAt: first.createdAt, text: 'A "{{message}}"\nB' };
  const b = {
    ...selection,
    role: second.role,
    createdAt: second.createdAt,
    comment: 'Why {{quotes}}?',
  };
  for (const [quotes, message] of [
    [[b, a, b], 'Compare {{quotes}}'],
    [[b], ''],
    [[a], ''],
  ]) {
    const prompt = await renderMessageQuotes(quotes, message);
    assert.ok(prompt.includes(JSON.stringify(quotes)));
    assert.ok(prompt.trimEnd().endsWith(('Current user message\n' + message).trimEnd()));
  }
});

test('V2 checks the body, quotes and comments before rendering and leaves template overhead to delivery', async () => {
  const item = { ...whole, role: first.role, createdAt: first.createdAt, text: 'x'.repeat(16000) };
  await assert.rejects(renderMessageQuotes([item, item, item], ''), { code: 'invalid_request' });
  const quotes = [{ ...item, comment: 'y'.repeat(16000) }];
  await assert.rejects(renderMessageQuotes(quotes, 'z'), { code: 'invalid_request' });
  const prompt = await renderMessageQuotes(quotes, '');
  assert.ok(prompt.includes(JSON.stringify(quotes)));
});

test('read each message once and freeze every quote in request order', async () => {
  const reads = [];
  const snapshots = await resolveMessageQuotes(
    [selection, whole, { ...selection, text: 'second', comment: 'How?' }, selection],
    'main',
    async ({ messageId }) => {
      reads.push(messageId);
      return { messages: [first, second].filter((m) => m.id === messageId) };
    },
  );
  const selected = { ...selection, role: second.role, createdAt: second.createdAt };
  assert.deepEqual(snapshots, [
    selected,
    { ...whole, role: first.role, text: first.text, createdAt: first.createdAt },
    { ...selected, text: 'second', comment: 'How?' },
    selected,
  ]);
  assert.deepEqual(reads.sort(), ['a', 'b']);
});

test('native history and synthesized replies share a single merged view', async () => {
  for (const [purpose, id] of [
    ['history', 'native:b'],
    ['main', 'assistant-run'],
  ]) {
    let reads = 0;
    const items = [whole, { ...selection, messageId: id }];
    const snapshots = await resolveMessageQuotes(items, purpose, async (limit) => {
      reads++;
      assert.equal(limit, Number.MAX_SAFE_INTEGER);
      return {
        messages: [
          { ...first, text: '', quote: { text: 'prior' } },
          { ...second, id },
        ],
      };
    });
    assert.equal(reads, 1);
    assert.deepEqual(
      snapshots.map((q) => q.text),
      ['prior', 'line'],
    );
  }
});

test('an unavailable, unfinished or empty quote rejects the entire request', async () => {
  for (const messages of [[], [{ ...second, runId: 'live' }], [{ ...second, origin: 'event' }]]) {
    await assert.rejects(
      resolveMessageQuotes([whole, selection], 'main', async ({ messageId }) => ({
        messages: messageId === 'a' ? [first] : messages,
        status: 'running',
        runId: 'live',
      })),
      { code: 'invalid_request' },
    );
  }
  await assert.rejects(
    resolveMessageQuotes([{ ...selection, text: ' ' }], 'main', async () => ({
      messages: [second],
    })),
    { code: 'invalid_request' },
  );
  await assert.rejects(
    resolveMessageQuotes([whole], 'main', async () => null),
    { code: 'not_found' },
  );
});
