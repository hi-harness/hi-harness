import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendUserDraftText,
  applyPrefill,
  emptyComposerDraft,
  updatePendingPrefills,
  type ComposerDraft,
} from './composer-draft.js';

const prefill = { text: 'Task', submitId: 'submit-1', contextText: 'Task details' };
const image = { kind: 'image' as const, name: 'draft.png', path: '/draft.png' };
const reference = {
  id: 'ref',
  title: 'Note',
  sourceId: 'notes',
  sourceLabel: 'Notes',
  contextText: 'Reference details',
};

test('an automatic prefill retains its request ID and context in an empty composer', () => {
  const result = applyPrefill(emptyComposerDraft, prefill, false);
  assert.equal(result.autoSubmitId, prefill.submitId);
  assert.equal(result.text, prefill.text);
  assert.equal(result.contextText, prefill.contextText);
});

const existing: Record<string, Partial<ComposerDraft>> = {
  text: { text: 'Draft' },
  attachment: { attachments: [image] },
  reference: { references: [reference] },
  combined: {
    text: 'Draft',
    attachments: [image],
    references: [reference],
    contextText: 'Earlier context',
  },
};
for (const [kind, fields] of Object.entries(existing)) {
  test('preserves a draft containing ' + kind + ' for manual submission', () => {
    const draft = { ...emptyComposerDraft, ...fields };
    const result = applyPrefill(draft, prefill, false);
    assert.equal(result.autoSubmitId, undefined);
    assert.equal(result.text, draft.text ? 'Draft\n\nTask' : 'Task');
    assert.equal(
      result.contextText,
      draft.contextText ? 'Earlier context\n\nTask details' : 'Task details',
    );
    assert.deepEqual(result.attachments, draft.attachments);
    assert.deepEqual(result.references, draft.references);
  });
}
test('a message quote or an edit in progress prevents automatic submission even while the draft is empty', () => {
  assert.equal(applyPrefill(emptyComposerDraft, prefill, true).autoSubmitId, undefined);
});
test('a second prefill keeps both texts and contexts pending manual submission', () => {
  const first = applyPrefill(emptyComposerDraft, prefill, false);
  const next = applyPrefill(
    first,
    { text: 'Next', submitId: 'submit-2', contextText: 'More' },
    false,
  );
  assert.equal(next.autoSubmitId, undefined);
  assert.equal(next.text, 'Task\n\nNext');
  assert.equal(next.contextText, 'Task details\n\nMore');
});

test('pending prefills survive reopening a goal and only the applied requests are consumed', () => {
  const main = { ...prefill, goalId: null };
  const first = { text: 'Task', goalId: 'A' };
  const second = { ...first };
  let pending = updatePendingPrefills(updatePendingPrefills([], main), first);
  pending = updatePendingPrefills(pending, { text: '', goalId: 'A' });
  pending = updatePendingPrefills(pending, second);
  pending = updatePendingPrefills(pending, { text: 'Other', goalId: 'B' });
  assert.deepEqual(
    pending.map((item) => item.goalId),
    [null, 'A', 'A', 'B'],
  );
  const remaining = updatePendingPrefills(pending, { consumed: [first, main] });
  assert.deepEqual(
    remaining.map((item) => item.goalId),
    ['A', 'B'],
  );
  assert.equal(remaining[0], second);
});

test('manual additions replace whitespace-only draft text without altering the addition', () => {
  const addition = '  档案第一行\n  第二行  ';
  for (const previous of ['', '   ', '\t\r\n', '\u00a0\u3000']) {
    assert.equal(appendUserDraftText(previous, addition), addition);
  }
});

test('successive manual additions preserve indentation, trailing whitespace and reference tokens', () => {
  const draft = '  正文\ufffc引用\ufffc  \n';
  const archive = appendUserDraftText(draft, 'AGENT.md');
  assert.equal(archive, draft + '\n\nAGENT.md');
  assert.equal(appendUserDraftText(archive, 'USER.md'), draft + '\n\nAGENT.md\n\nUSER.md');
});
