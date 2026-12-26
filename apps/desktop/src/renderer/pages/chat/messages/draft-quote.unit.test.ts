import assert from 'node:assert/strict';
import test from 'node:test';
import { createDraftQuote, quoteInput, quotesByMessage } from './draft-quote.js';

const source = { id: 'a', role: 'assistant', text: '**Plan**', createdAt: '' } as const;

test('whole quotes send only the ID, selections send literal text and nonblank comments', () => {
  const whole = createDraftQuote(source, undefined, 'Plan');
  whole.preview.comment = '  ';
  const selection = createDraftQuote(source, {
    text: 'Plan',
    offsets: { start: 0, end: 4 },
  });
  selection.preview.comment = 'Keep this';
  assert.equal(whole.preview.text, source.text);
  assert.equal(whole.visibleText, 'Plan');
  assert.deepEqual([whole, selection].map(quoteInput), [
    { mode: 'message', messageId: 'a' },
    { mode: 'selection', messageId: 'a', text: 'Plan', comment: 'Keep this' },
  ]);
});

test('repeated quotes retain their global order when grouped and renumber after deletion', () => {
  const a = createDraftQuote(source);
  const b = createDraftQuote({ ...source, id: 'b' });
  const repeat = createDraftQuote(source);
  assert.notEqual(repeat.localId, a.localId);
  assert.deepEqual(quotesByMessage([a, b, repeat]).get('a'), [
    { item: a, index: 0 },
    { item: repeat, index: 2 },
  ]);
  assert.deepEqual(quotesByMessage([b, repeat]).get('a'), [{ item: repeat, index: 1 }]);
});
