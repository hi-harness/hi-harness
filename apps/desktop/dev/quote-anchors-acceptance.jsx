import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import '../src/renderer/app/styles.css';
import { client } from '../src/renderer/host/chat-client.js';
import { saveDesktopLanguage, t } from '../src/renderer/i18n/locale.js';
import { ChatView } from '../src/renderer/pages/chat/chat.js';
import { ConversationDrafts } from '../src/renderer/pages/chat/composer-draft.js';
import { referenceToken } from '../src/renderer/pages/chat/references/reference-draft.js';
import { DesktopToastLayer } from '../src/renderer/ui/result-toast.js';
import { ChatMessages } from '../src/renderer/pages/chat/chat-messages.js';
import '../src/renderer/pages/chat/composer-refinement.css';
import { MessageMarkdown } from '../src/renderer/pages/chat/messages/message-markdown.js';
import { QuotableMessage } from '../src/renderer/pages/chat/messages/message-quote.js';
import { QuoteList } from '../src/renderer/pages/chat/messages/quote-list.js';

const columns = Array.from({ length: 12 }, (_, i) => 'Column' + i);
const message = {
  id: 'source',
  role: 'assistant',
  createdAt: '2026-01-01T00:00:00Z',
  text: [
    '~~~text',
    'x'.repeat(30) + ' CodeTarget ' + 'y'.repeat(180),
    '~~~',
    '',
    columns.join(' | '),
    columns.map(() => '---').join(' | '),
    columns.map((value, i) => (i === 2 ? 'TableTarget' : value)).join(' | '),
  ].join('\n'),
};
const root = createRoot(document.querySelector('#root'));
const query = (selector) => document.querySelector(selector);
const frame = () => new Promise(requestAnimationFrame);

async function waitFor(check, reason) {
  const deadline = performance.now() + 2000;
  while (!check()) {
    if (performance.now() >= deadline) throw Error(reason);
    await frame();
  }
}

function SourceMessage({ source, controls }) {
  return (
    <div className="message-group assistant" data-chat-message={source.id} tabIndex={-1}>
      <div className="bubble assistant">
        <QuotableMessage message={source} controls={controls} enabled quotable>
          <MessageMarkdown text={source.text} />
        </QuotableMessage>
      </div>
    </div>
  );
}

function render(item, readOnly, source = message) {
  const controls = {
    items: readOnly ? [] : [item],
    focus: { item, readOnly },
    close: () => {},
  };
  flushSync(() =>
    root.render(
      <div className="chat-view" style={{ width: 720, height: 480 }}>
        <div className="messages">
          <SourceMessage source={source} controls={controls} />
        </div>
      </div>,
    ),
  );
}

async function verify(selector, text) {
  const item = { messageId: message.id, mode: 'selection', localId: text, text };
  render(item, false);
  // Allow the initial ResizeObserver delivery to finish before scrolling.
  await frame();
  await frame();
  const viewport = query(selector);
  const positions = () =>
    ['.quote-highlight', '.quote-marker', '.quote-editor'].map(
      (name) => query(name).getBoundingClientRect().left,
    );
  const before = positions();
  viewport.scrollLeft = 80;
  await waitFor(
    () =>
      viewport.scrollLeft === 80 && positions().every((x, i) => Math.abs(before[i] - x - 80) < 1),
    selector + ' did not move the highlight, marker and editor with the text',
  );
  const left = viewport.getBoundingClientRect().left;
  const width = query('.quote-highlight').getBoundingClientRect().width;
  viewport.scrollLeft = before[0] - left + 10;
  await waitFor(() => {
    const rect = query('.quote-highlight').getBoundingClientRect();
    return Math.abs(rect.left - left) < 1 && Math.abs(rect.width - width + 10) < 1;
  }, selector + ' did not clip the partial selection');
  viewport.scrollLeft = viewport.scrollWidth;
  await waitFor(
    () => !query('.quote-marker, .quote-highlight, .quote-editor'),
    selector + ' left an overlay outside the viewport',
  );
  render(item, true);
  if (!query('.quote-locator') || !query('.quote-highlight'))
    throw Error(selector + ' did not reveal the original selection on a read-only jump');
}

const source = { ...message, text: 'New York' };
const selection = { messageId: source.id, mode: 'selection', text: source.text };

function DraftChat({ items: initialItems }) {
  const [items, setItems] = useState(initialItems);
  const [focus, setFocus] = useState();
  const controls = {
    items,
    emptyBodyIds: new Set(),
    focus,
    close: () => setFocus(undefined),
    edit: (item) => setFocus({ item, readOnly: false }),
    change: (item, comment) =>
      setItems((current) =>
        current.map((q) => (q.localId === item.localId ? { ...q, comment } : q)),
      ),
  };
  return (
    <div
      className="chat-view"
      style={{
        width: 720,
        height: 560,
        '--spacing': '4px',
        '--chat-header-height': '60px',
        '--chat-footer-height': '170px',
      }}
    >
      <ChatMessages conversationId="test" turns={[]} lastMessageText="After">
        <div style={{ height: 900 }}>Before</div>
        <SourceMessage source={source} controls={controls} />
        <div style={{ height: 900 }}>After</div>
      </ChatMessages>
      <div className="composer-area composer-dock" style={{ height: 170 }}>
        <div className="composer">
          <QuoteList
            items={controls.items}
            emptyBodyIds={controls.emptyBodyIds}
            onOpen={controls.edit}
            onRemove={() => {}}
          />
        </div>
      </div>
    </div>
  );
}

async function verifyFirstEdit(language, covered) {
  await saveDesktopLanguage(language);
  const comment = covered ? 'Long comment\n'.repeat(10) : '';
  const items = [{ ...selection, localId: 'draft', offset: 0, comment }];
  flushSync(() => root.render(<DraftChat key={language} items={items} />));
  await frame();
  const view = query('.messages');
  const bounds = view.getBoundingClientRect();
  const footer = query('.composer-dock').getBoundingClientRect();
  const body = query('.quotable-message-body');
  if (covered) {
    view.scrollTop += body.getBoundingClientRect().top - footer.top - 60;
    await frame();
    const rect = body.getBoundingClientRect();
    if (rect.top < footer.top || rect.bottom > bounds.bottom)
      throw Error('Expected the composer to cover the source inside the viewport');
  } else if (body.getBoundingClientRect().bottom >= bounds.top) {
    throw Error('Expected the source above the viewport');
  }
  flushSync(() => query('.quote-count').click());
  flushSync(() => query('.quote-edit').click());
  const top = bounds.top + parseFloat(getComputedStyle(view).scrollPaddingTop);
  const bottom = bounds.bottom - parseFloat(getComputedStyle(view).scrollPaddingBottom);
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    return (
      rect.height > 0 &&
      rect.top >= top &&
      rect.bottom <= bottom &&
      el.checkVisibility({ visibilityProperty: true })
    );
  };
  await waitFor(() => {
    const editor = query('.quote-editor');
    return (
      editor &&
      visible(editor) &&
      visible(query('.quote-editor textarea')) &&
      visible(body) &&
      visible(query('.quote-marker'))
    );
  }, language + ' first edit did not reveal the source, marker and editor above the composer');
  const input = query('.quote-editor textarea');
  if (input.placeholder !== t('desktop.quotes.placeholder'))
    throw Error(language + ' comment prompt did not match the selected language');
  await waitFor(
    () => document.activeElement === input,
    language + ' comment did not receive focus on first edit',
  );

  const marker = query('.quote-marker');
  const editor = query('.quote-editor');
  view.scrollTop += marker.getBoundingClientRect().bottom - (bottom - 4);
  await waitFor(() => {
    const rect = marker.getBoundingClientRect();
    return (
      visible(marker) &&
      bottom - rect.bottom < 5 &&
      visible(editor) &&
      editor.getBoundingClientRect().bottom <= rect.top
    );
  }, 'The editor should move above the marker at the lower reading edge');

  view.scrollTop += marker.getBoundingClientRect().top - footer.top - 60;
  await waitFor(() => {
    const rect = marker.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit?.closest('.composer-dock') && !editor.checkVisibility({ visibilityProperty: true });
  }, 'The marker or editor blocked the composer after scrolling');
}

async function verifyCommentComposition() {
  const items = [
    { ...selection, localId: 'first', comment: 'First' },
    { ...selection, localId: 'second', comment: 'AB' },
  ];
  flushSync(() => root.render(<DraftChat key="composition" items={items} />));
  await frame();
  flushSync(() => query('.quote-count').click());
  flushSync(() => document.querySelectorAll('.quote-edit')[1].click());
  await waitFor(() => query('.quote-editor textarea')?.matches(':focus'), 'No active comment');
  const input = query('.quote-editor textarea');
  input.setSelectionRange(1, 1);
  input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  // Each IME update replaces the marked range. Rewriting the value collapses it.
  for (const data of ['n', 'ni', '你']) {
    input.setRangeText(data, input.selectionStart, input.selectionEnd, 'select');
    const event = new InputEvent('input', {
      bubbles: true,
      inputType: 'insertCompositionText',
      isComposing: true,
      data,
    });
    flushSync(() => input.dispatchEvent(event));
    if (input.value !== 'A' + data + 'B') throw Error('Lost the composition range: ' + input.value);
  }
  input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你' }));
  flushSync(() => query('.quote-done').click());
  flushSync(() => query('.quote-count').click());
  const comments = document.querySelectorAll('.quote-list-entry .quote-content:last-child');
  if (comments[0].textContent !== 'First' || comments[1].textContent !== 'A你B')
    throw Error('The composed comment was not saved to the second quote');
}

function verifySelectionRelease() {
  const text = '回复 # echo hello';
  let added;
  flushSync(() =>
    root.render(
      <div className="messages">
        {['first', 'second'].map((id) => (
          <div key={id} className="bubble user">
            <QuotableMessage
              message={{ ...message, id, role: 'user', text }}
              controls={{ items: [] }}
              enabled
              quotable
              onQuote={(item, offset) => {
                added = { item, offset };
              }}
            >
              {text}
            </QuotableMessage>
          </div>
        ))}
      </div>,
    ),
  );
  const [first, second] = document.querySelectorAll('.quotable-message-body');
  function dragToPadding(end) {
    flushSync(() => {
      first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      window.getSelection().setBaseAndExtent(first.firstChild, 3, end.firstChild, text.length);
      end.closest('.bubble').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
  }
  dragToPadding(second);
  if (query('.quote-selection-action')) throw Error('Cross-message selections cannot be quoted');
  dragToPadding(first);
  const action = query('.quote-selection-action');
  if (!action) throw Error('Releasing over bubble padding lost the selection action');
  flushSync(() => action.click());
  if (added?.item.messageId !== 'first' || added.item.text !== '# echo hello' || added.offset !== 3)
    throw Error('The selection lost its source, text or offset');
}

function verifyRepeatedSelections() {
  function expectMessage(reason) {
    if (document.activeElement !== query('[data-chat-message]') || query('.quote-highlight'))
      throw Error(reason);
  }
  function expectSecond(reason) {
    const second = query('.message-markdown p:last-child').getBoundingClientRect();
    const highlight = query('.quote-highlight')?.getBoundingClientRect();
    if (!highlight || highlight.top < second.top || highlight.bottom > second.bottom)
      throw Error(reason);
  }
  const repeated = { ...source, text: 'New York\n\nNew York' };
  render(selection, true, repeated);
  expectMessage('An ambiguous history selection should locate only the message');
  const offset = query('.quotable-message-body').textContent.lastIndexOf(selection.text);
  render({ ...selection, localId: 'second', offset }, false, repeated);
  expectSecond('The draft offset did not select the second occurrence');
  render(selection, true, { ...source, text: 'NewYork\n\nNew York' });
  expectSecond('The unique exact history match should take precedence over normalized text');

  const split = { ...selection, text: 'New\nYork' };
  render(split, true, { ...source, text: 'New York\n\nNewYork' });
  expectMessage('Ignoring whitespace made two possible history matches');
  render(split, true, source);
  if (!query('.quote-locator') || !query('.quote-highlight'))
    throw Error('The unique history selection lost its highlight');
}

async function verifyFailedQuoteCheck(language, { switchChats = false, edit = false } = {}) {
  await saveDesktopLanguage(language);
  const chat = {
    conversationId: 'chat',
    profileId: 'fixture',
    kind: 'dsh',
    purpose: switchChats ? 'history' : 'main',
    model: { id: 'fixture' },
    messages: [source],
    events: [],
    runs: [],
    status: 'succeeded',
    canSend: true,
  };
  const other = { ...chat, conversationId: 'other' };
  Object.assign(client, {
    profiles: async () => [{ profileId: chat.profileId, kind: chat.kind, availability: 'ready' }],
    models: async () => [{ id: 'fixture', name: 'Fixture' }],
    get: async (id) => (id === other.conversationId ? other : chat),
    watch: () => ({ close() {}, refresh() {} }),
    referenceSources: async () => [],
  });
  const drafts = new ConversationDrafts();
  const reference = {
    id: 'a'.repeat(64),
    sourceId: 'dsh:fixture',
    sourceLabel: 'Fixture',
    title: 'Archived chat',
    contextText: 'Archived context',
  };
  const draft = {
    text: 'Compare ' + referenceToken(reference.id),
    attachments: [],
    references: [reference],
    quotes: ['New', 'York'].map((text) => ({
      ...selection,
      role: source.role,
      createdAt: source.createdAt,
      localId: text,
      text,
      comment: 'Why ' + text + '?',
    })),
  };
  drafts.set(chat.conversationId, draft);
  const requests = [];
  const status = Promise.withResolvers();
  const original = window.fetch;
  window.fetch = async (url, options) => {
    if (url !== '/hh-api/v1/status' && !url.includes('/messages')) return original(url, options);
    requests.push(options.method + ' ' + url);
    return status.promise;
  };
  function openChat(snapshot) {
    flushSync(() =>
      root.render(
        <div key={language + switchChats + edit + snapshot.conversationId} style={{ height: 680 }}>
          <DesktopToastLayer />
          <ChatView
            initialChat={snapshot}
            composerDrafts={drafts}
            agentName="Fixture"
            harnessRevision={0}
            modelSettingsRevision={0}
            onOpenSettings={() => {}}
          />
        </div>,
      ),
    );
    return query('.composer .reference-composer');
  }
  try {
    let editor = openChat(chat);
    await waitFor(() => query('button.send:not(:disabled)'), 'Send unavailable');
    query('button.send').click();
    await waitFor(() => requests.length, 'Missing capability check');
    if (switchChats) {
      editor = openChat(other);
      if (edit) editor = openChat(chat);
    }
    if (edit) {
      editor.textContent = 'New draft';
      editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }
    status.reject(Error('offline'));
    if (switchChats) {
      await frame();
      if (document.body.textContent.includes(t('desktop.chat.quoteStatusFailed')))
        throw Error('Failure leaked to a different view');
      if (!edit) {
        if (editor.textContent) throw Error('Draft leaked to another chat');
        editor = openChat(chat);
      }
    } else {
      await waitFor(
        () => document.body.textContent.includes(t('desktop.chat.quoteStatusFailed')),
        language + ' missing status failure',
      );
    }
    if (requests.join() !== 'GET /hh-api/v1/status')
      throw Error('Unexpected requests: ' + requests);
    if (edit) {
      if (
        editor.textContent !== 'New draft' ||
        drafts.get(chat.conversationId).text !== 'New draft'
      )
        throw Error('Newer draft was overwritten');
      return;
    }
    if (
      !editor.textContent.includes('Compare') ||
      !editor.querySelector('[data-reference-id="' + reference.id + '"]') ||
      query('.messages .bubble.user')
    )
      throw Error('Unsent draft was lost or shown as submitted');
    query('.composer .quote-count').click();
    await waitFor(() => document.querySelectorAll('.quote-edit').length === 2, 'Missing quotes');
    const comments = [...document.querySelectorAll('.quote-open .quote-content:last-child')];
    if (
      comments.length !== 2 ||
      comments.some((node, index) => node.textContent !== draft.quotes[index].comment)
    )
      throw Error('Comments changed order');
    document.querySelectorAll('.quote-edit')[1].click();
    await waitFor(
      () => query('.quote-editor textarea')?.value === 'Why York?',
      'Second comment is no longer editable',
    );
  } finally {
    window.fetch = original;
  }
}

await verify('.code-block pre', 'CodeTarget');
await verify('.markdown-table', 'TableTarget');
verifySelectionRelease();
for (const covered of [true, false]) {
  await verifyFirstEdit('zh-CN', covered);
  await verifyFirstEdit('en', covered);
}
await verifyCommentComposition();
verifyRepeatedSelections();
for (const language of ['zh-CN', 'en']) {
  await verifyFailedQuoteCheck(language);
  await verifyFailedQuoteCheck(language, { edit: true });
  await verifyFailedQuoteCheck(language, { switchChats: true });
  await verifyFailedQuoteCheck(language, { switchChats: true, edit: true });
}
