import assert from 'node:assert/strict';
import test from 'node:test';
import {
  orderedReferences,
  referenceToken,
  referenceSegments,
  referenceDraftText,
  referenceClipboardText,
  referenceDeleteRange,
} from './reference-draft.js';
const a = {
  id: 'a'.repeat(64),
  sourceId: 'archive:x',
  sourceLabel: 'archive',
  title: '甲',
  sourceUrl: 'https://example.test/share?token=synthetic%3D',
};
const b = { id: 'b'.repeat(64), sourceId: 'codex:x', sourceLabel: 'Codex', title: '乙' };
test('inline references preserve insertion position, source order, repeat occurrences and surrounding text', () => {
  const draft =
    '比较 ' +
    referenceToken(b.id) +
    ' 和 ' +
    referenceToken(a.id) +
    '，参考 ' +
    referenceToken(b.id);
  assert.deepEqual(orderedReferences(draft, [a, b]), [b, a]);
  assert.equal(
    referenceDraftText(draft, [a, b]),
    '比较 @Codex · 乙 和 @archive · 甲，参考 @Codex · 乙',
  );
  assert.equal(referenceClipboardText(referenceToken(a.id), [a]), a.sourceUrl);
  assert.ok(!referenceDraftText(draft, [a, b]).includes('synthetic'));
  assert.deepEqual(orderedReferences('删除后只剩正文', [a, b]), []);
  assert.deepEqual(referenceSegments('原始链接 ' + a.sourceUrl, [a]), ['原始链接 ' + a.sourceUrl]);
  assert.equal(referenceClipboardText(a.sourceUrl, [a]), a.sourceUrl);
});

test('backspace and delete remove a reference atomically without consuming surrounding prose', () => {
  const token = referenceToken(a.id),
    draft = '前文' + token + ' 后文';
  assert.deepEqual(
    referenceDeleteRange(draft, [a], 2 + token.length + 1, 2 + token.length + 1, true),
    { start: 2, end: 2 + token.length + 1 },
  );
  assert.deepEqual(referenceDeleteRange(draft, [a], 2 + token.length, 2 + token.length, true), {
    start: 2,
    end: 2 + token.length,
  });
  assert.deepEqual(referenceDeleteRange(draft, [a], 2, 2, false), {
    start: 2,
    end: 2 + token.length,
  });
  assert.equal(referenceDeleteRange(draft, [a], draft.length, draft.length, true), undefined);
  assert.deepEqual(referenceDeleteRange(draft, [a], 1, 3, true), {
    start: 1,
    end: 2 + token.length,
  });
  const repeated = token + ' ' + token;
  assert.deepEqual(referenceDeleteRange(repeated, [a], repeated.length, repeated.length, true), {
    start: token.length + 1,
    end: repeated.length,
  });
});
