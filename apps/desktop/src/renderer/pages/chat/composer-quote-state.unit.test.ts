import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPrefill,
  ConversationDrafts,
  emptyComposerDraft,
  legacyQuoteNotice,
} from './composer-draft.js';
const item = {
  mode: 'selection' as const,
  messageId: 'source',
  role: 'assistant' as const,
  text: 'One',
  createdAt: '2026-12-19T08:00:00Z',
};
const quoteDraft = {
  ...emptyComposerDraft,
  quotes: [item, { ...item, text: 'Two', comment: 'Why?' }],
};
test('appending text keeps quotes but a replacement cannot inherit another request', () => {
  assert.deepEqual(applyPrefill(quoteDraft, { text: 'more' }).quotes, quoteDraft.quotes);
  assert.equal(applyPrefill(quoteDraft, { text: 'new', replace: true }).quotes?.length ?? 0, 0);
});
test('clearing a draft with a message and quotes leaves other chats intact', () => {
  const drafts = new ConversationDrafts();
  drafts.set('a', { ...quoteDraft, text: 'Compare' });
  drafts.set('b', quoteDraft);
  drafts.set('a', emptyComposerDraft);
  assert.equal(drafts.get('a'), emptyComposerDraft);
  assert.equal(drafts.get('b'), quoteDraft);
});

test('legacy notices describe omitted quotes and comments', () => {
  const first = { ...item, comment: 'Explain' };
  assert.equal(legacyQuoteNotice(quoteDraft.quotes, true), 'firstOnly');
  assert.equal(legacyQuoteNotice([first, item], false), 'firstOnly');
  assert.equal(legacyQuoteNotice([first, item], true), 'commentOmitted');
  assert.equal(legacyQuoteNotice([first], true), 'commentOmitted');
});

test('legacy notices distinguish a promoted comment, default prompt and unchanged message', () => {
  assert.equal(legacyQuoteNotice([{ ...item, comment: 'Explain' }], false), 'commentSent');
  assert.equal(legacyQuoteNotice([item], false), 'promptSent');
  assert.equal(legacyQuoteNotice([item], true), undefined);
});
