import assert from 'node:assert/strict';
import test from 'node:test';
import { referenceToken } from '../references/reference-draft.js';
import { chatNavigationTurns, chatTimeline } from '../chat-timeline.js';
import { messageClipboardText, messageReferences, quotePreviewText } from './message-references.js';
const reference = {
  id: 'a'.repeat(64),
  sourceId: 'codex:local',
  sourceLabel: 'Codex',
  title: '标题 · 细节',
  iconUrl: '/source-codex.png',
};
test('reference chips consume only their exact footer, preserve prose, and work without live sources', () => {
  const footer = '引用 Codex · 标题 · 细节';
  assert.deepEqual(messageReferences({ text: '问题\n' + footer, references: [reference] }, []), {
    text: '问题',
    references: [reference],
  });
  assert.equal(messageReferences({ text: footer, references: [reference] }, []).text, '');
  assert.equal(
    messageReferences({ text: footer + '\n正文', references: [reference] }, []).text,
    footer + '\n正文',
  );
  assert.deepEqual(messageReferences({ text: footer }, []), { text: footer, references: [] });
});

test('copying a message expands repeated inline references to their labels or source URLs', () => {
  const link = { ...reference, id: 'b'.repeat(64), sourceUrl: 'https://example.test/share?id=24' };
  const local = referenceToken(reference.id);
  const text = `比较 ${local} 和 ${referenceToken(link.id)}，再看 ${local}`;
  assert.equal(
    messageClipboardText({ text, references: [link, reference] }),
    '比较 @Codex · 标题 · 细节 和 https://example.test/share?id=24，再看 @Codex · 标题 · 细节',
  );
});

test('copying an untitled reference uses the same fallback as its chip', () => {
  assert.equal(
    messageClipboardText({
      text: referenceToken(reference.id),
      references: [{ ...reference, title: ' ' }],
    }),
    '@Codex · 未命名会话',
  );
});

test('sidechat draft previews hide context without changing whole quotes or selections', () => {
  const body = 'Check the code';
  const text = '<environment_context>hidden</environment_context>\n' + body;
  const quote = {
    mode: 'message',
    messageId: 'native:source',
    role: 'user',
    text,
    createdAt: '2026-01-01T00:00:00Z',
  } as const;
  const empty = new Set<string>();
  assert.equal(quotePreviewText(quote, empty, true), body);
  assert.equal(quote.text, text);
  assert.equal(quotePreviewText(quote, empty), text);
  assert.equal(quotePreviewText({ ...quote, mode: 'selection' }, empty, true), text);
  assert.equal(quotePreviewText(quote, new Set([quote.messageId]), true), '（无正文）');
});

test('copy and whole-message previews match navigation for empty bodies without exposing prior comments', () => {
  const quote = {
    mode: 'message',
    messageId: 'original',
    role: 'assistant',
    text: 'Original message',
    createdAt: '2026-01-01T00:00:00Z',
  } as const;
  assert.equal(messageClipboardText({ text: 'Hello @Alice', quote }), 'Hello @Alice');
  const messages = [
    { id: 'legacy', text: '', quote },
    { id: 'multi', text: ' \n', quotes: [quote, { ...quote, comment: 'Explain' }] },
    { id: 'normal', text: 'Hello @Alice', quotes: [quote] },
  ].map((m) => ({ ...m, role: 'user' as const, createdAt: quote.createdAt }));
  const { emptyBodyIds } = chatTimeline(messages, [], 'main');
  for (const source of messages.slice(0, 2)) {
    const preview = chatNavigationTurns([source], [], 'main')[0]!.text;
    assert.equal(preview, '（无正文）');
    assert.equal(messageClipboardText(source), preview);
    assert.equal(quotePreviewText({ ...quote, messageId: source.id }, emptyBodyIds), preview);
  }
  assert.equal(quotePreviewText({ ...quote, messageId: 'normal' }, emptyBodyIds), quote.text);
  assert.equal(
    quotePreviewText({ ...quote, mode: 'selection', messageId: 'multi' }, emptyBodyIds),
    quote.text,
  );
  assert.equal(quotePreviewText(quote, emptyBodyIds), quote.text);
});
