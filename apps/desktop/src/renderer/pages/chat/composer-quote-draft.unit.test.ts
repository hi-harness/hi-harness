import assert from 'node:assert/strict';
import test from 'node:test';
import { compileMessageQuoteInput } from '@hi-harness/prompts';
import {
  ConversationDrafts,
  createDraftQuote,
  emptyComposerDraft,
  hasVisibleDraft,
} from './composer-draft.js';

function pair() {
  const source = {
    mode: 'selection' as const,
    messageId: '56c8873c-a7c3-4e65-bb2d-005fce6f140c',
    role: 'assistant' as const,
    createdAt: '2026-12-17T10:00:00.000Z',
  };
  return [
    { ...source, text: '保留七天' },
    { ...source, text: '每天备份', comment: '改成每周可以吗？' },
  ];
}

test('whole quotes count hidden sidechat context even after paging, selections count only selected text', async () => {
  const source = {
    id: 'native:source',
    role: 'user' as const,
    createdAt: '2026-01-01T00:00:00Z',
    text: '<environment_context>' + 'x'.repeat(16_000) + '</environment_context>\nvisible',
  };
  const chat = { status: 'succeeded' as const, messages: [source] };
  const whole = createDraftQuote(chat, { mode: 'message', messageId: source.id });
  const selection = createDraftQuote(chat, {
    mode: 'selection',
    messageId: source.id,
    text: 'visible',
  });
  assert.ok(whole && selection);
  chat.messages = [];
  assert.equal(whole.text, source.text);
  assert.equal(selection.text, 'visible');
  assert.ok((await compileMessageQuoteInput('compare', [whole, whole])).excess > 0);
  assert.equal((await compileMessageQuoteInput('compare', [selection, selection])).excess, 0);
});

test('U16 | one unannotated selection is visible even without body text', () => {
  const draft = { ...emptyComposerDraft, quotes: pair().slice(0, 1) };
  assert.equal(hasVisibleDraft(draft), true);
});

test('U17 | whitespace without any quote or attachment remains empty', () => {
  const draft = { ...emptyComposerDraft, text: ' \t\n', quotes: [] };
  assert.equal(hasVisibleDraft(draft), false);
});

test('U18 | a quote-only draft survives switching chats and clearing the other chat', () => {
  const drafts = new ConversationDrafts();
  const draft = { ...emptyComposerDraft, quotes: pair() };
  drafts.set('A', draft);
  assert.deepEqual(drafts.get('B'), emptyComposerDraft);
  drafts.set('B', { ...emptyComposerDraft, text: '另一条草稿' });
  drafts.set('B', emptyComposerDraft);
  assert.equal(drafts.hasDraftOutside('B'), true);
  assert.deepEqual(drafts.get('A'), { ...emptyComposerDraft, quotes: pair() });
});

test('U19 | clearing the last quote clears only its own draft', () => {
  const drafts = new ConversationDrafts();
  const draft = { ...emptyComposerDraft, quotes: pair() };
  drafts.set('A', draft);
  drafts.set('B', { ...emptyComposerDraft, text: '比较两个方案。' });
  assert.equal(drafts.hasDraftOutside('B'), true);
  drafts.set('A', emptyComposerDraft);
  assert.equal(drafts.hasDraftOutside('B'), false);
  assert.equal(drafts.get('B').text, '比较两个方案。');
});

test('U20 | a later edit replaces the saved comment without changing the first selection', () => {
  const drafts = new ConversationDrafts();
  const before = { ...emptyComposerDraft, text: '比较', quotes: pair() };
  drafts.set('A', before);
  const after = {
    ...before,
    quotes: [pair()[0]!, { ...pair()[1]!, comment: '每周一次\n可以吗？' }],
  };
  drafts.set('A', after);
  assert.deepEqual(drafts.get('A'), {
    ...emptyComposerDraft,
    text: '比较',
    quotes: [pair()[0], { ...pair()[1], comment: '每周一次\n可以吗？' }],
  });
});
