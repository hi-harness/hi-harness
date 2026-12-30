import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chatInlineImagePath,
  isChatInlineImagePath,
  readChatInlineImage,
  splitChatInlineImages,
} from '../dist/index.js';

test('inline references are scoped to the current message and survive encoded native IDs', () => {
  const source = { conversationId: 'c-1', messageId: 'native:1/abc (图)' };
  const path = chatInlineImagePath(source.conversationId, source.messageId, 0);
  const markdown = '![a\\]b](' + path + ')';
  assert.deepEqual(splitChatInlineImages('one' + markdown + 'two', source), [
    { kind: 'text', text: 'one' },
    { kind: 'image', alt: 'a]b', path },
    { kind: 'text', text: 'two' },
  ]);
  for (const other of [
    undefined,
    { ...source, messageId: 'other' },
    { ...source, conversationId: 'other' },
  ]) {
    assert.deepEqual(splitChatInlineImages(markdown, other), [{ kind: 'image', alt: 'a]b' }]);
  }
  const code = '`' + markdown + '`';
  assert.deepEqual(splitChatInlineImages(code, source), [{ kind: 'text', text: code }]);
  for (const target of [
    '/Users/host/(abc',
    '</Users/host/picture.png',
    'https://example.com/x.png)',
    'file:///tmp/path)',
  ]) {
    assert.deepEqual(splitChatInlineImages('![partial](' + target), [
      { kind: 'image', alt: 'partial' },
    ]);
  }
});

test('chat image reads reject arbitrary paths and non-image responses', async () => {
  const path = chatInlineImagePath('c', 'm', 0);
  for (const invalid of [
    path + '?path=x',
    path + '0',
    path.replace('/c/', '/../'),
    '/v1/plugins',
    path.replace('/m/', '/%xx/'),
  ]) {
    assert.equal(isChatInlineImagePath(invalid), false);
    await assert.rejects(readChatInlineImage(invalid, assert.fail), /Invalid chat image/);
  }
  await assert.rejects(
    readChatInlineImage(path, async () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html' },
      bodyBase64: 'eA==',
    })),
    /unavailable/,
  );
});
