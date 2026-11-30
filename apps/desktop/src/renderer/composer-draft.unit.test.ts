import assert from 'node:assert/strict';
import test from 'node:test';
import { appendDraftText, ConversationDrafts, emptyComposerDraft } from './composer-draft.js';

test('switching conversations preserves independent drafts and sending one clears only that draft', () => {
  const drafts = new ConversationDrafts();
  const attachment = { kind: 'image' as const, name: 'photo.png', path: '/photo.png' };
  const reference = {
    id: 'ref',
    title: 'Note',
    sourceId: 'notes',
    sourceLabel: 'Notes',
    contextText: 'Excerpt',
  };
  const a = { text: 'first', attachments: [attachment], references: [reference] };
  const b = { ...emptyComposerDraft, text: 'second' };
  drafts.set('A', a);
  assert.equal(drafts.get('B'), emptyComposerDraft);
  drafts.set('B', b);
  assert.equal(drafts.get('A'), a);
  drafts.set('A', emptyComposerDraft);
  assert.equal(drafts.get('A'), emptyComposerDraft);
  assert.equal(drafts.get('B'), b);
});

test('appending to an empty or whitespace-only draft preserves the formatting of meaningful text', () => {
  assert.equal(appendDraftText(' \t\n　', '  section'), '  section');
  assert.equal(appendDraftText('  note  ', 'section'), '  note  \n\nsection');
});
