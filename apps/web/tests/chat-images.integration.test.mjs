import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chatInlineImagePath } from '@hi-harness/client-sdk';
import { readMessageQuotes } from '@hi-harness/contracts';
import { MessageBubble } from '../dist/ui/components/chat.js';
import { extractMedia } from '../dist/runtime.js';

test('user bubbles show ordered quotes and their comments even without a body', () => {
  const render = (message) =>
    renderToStaticMarkup(
      createElement(MessageBubble, {
        role: 'user',
        text: message.text,
        quotes: readMessageQuotes(message),
      }),
    );
  const first = { mode: 'selection', messageId: 'reply', text: 'Keep for seven days' };
  const second = { ...first, text: 'Back up daily', comment: 'Could we do this weekly?' };
  const html = render({ text: '', quotes: [first, second, first] });
  assert.deepEqual(html.match(/Keep for seven days|Back up daily|Could we do this weekly\?/g), [
    first.text,
    second.text,
    second.comment,
    first.text,
  ]);
  assert.match(render({ text: 'Explain', quote: first }), /Keep for seven days.*Explain/s);
});

test('assistant images stay in prose, apart from attachments and code examples', () => {
  const source = { conversationId: 'chat', messageId: 'reply:1' };
  const path = chatInlineImagePath(source.conversationId, source.messageId, 0);
  const other = chatInlineImagePath(source.conversationId, 'reply:2', 0);
  const image = '![Diagram](' + path + ')';
  const media = extractMedia({
    text: [
      'Before ' + image + ' after',
      '~~~md',
      image,
      '~~~',
      '`' + image + '`',
      '![Another](' + other + ')',
      '![Remote](https://example.org/file.png)',
      '![Loading](/Users/example/chart',
    ].join('\n'),
    attachments: [{ attachmentId: 'a', name: 'notes.pdf', kind: 'file' }],
  });
  assert.deepEqual(
    media.items.map((item) => item.name),
    ['notes.pdf'],
  );
  const requested = [];
  const inlineImages = {
    ...source,
    render: (path, alt) => {
      requested.push(path);
      return createElement('button', null, alt);
    },
  };
  const render = (role) =>
    renderToStaticMarkup(
      createElement(MessageBubble, { role, text: media.text, quotes: [], inlineImages }),
    );
  const html = render('assistant');
  assert.match(html, /Before <button>Diagram<\/button> after/);
  assert.ok(html.includes(image));
  assert.ok(html.includes('Loading'));
  assert.doesNotMatch(html, /\/Users\/example|example\.org|reply%3A2/);
  assert.ok(render('user').includes(image));
  assert.deepEqual(requested, [path]);
});
