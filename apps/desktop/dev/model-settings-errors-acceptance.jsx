import { DesktopToastLayer, FeedbackToast } from '../src/renderer/ui/result-toast.js';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '../src/renderer/pages/chat/chat';
import { ConversationDrafts } from '../src/renderer/pages/chat/composer-draft';
import { client } from '../src/renderer/host/chat-client';
import { SettingsDetailContext } from '../src/renderer/ui/components';
import { initializeLanguage, t } from '../src/renderer/i18n/locale';
import { SettingsFormDialog } from '../src/renderer/pages/settings/settings-form-dialog';
import { SettingsDialog } from '../src/renderer/pages/settings/settings';

const chat = {
  conversationId: 'fixture',
  profileId: 'codex',
  kind: 'codex',
  purpose: 'main',
  model: { id: 'fixture' },
  messages: [],
  events: [],
  runs: [],
  status: 'running',
  runId: 'run',
  canSend: true,
};
const noop = () => {};
function ChatWithSettings({ initialChat = chat }) {
  const [page, setPage] = useState(null);
  const [models, setModels] = useState(null);
  const [runtime, setRuntime] = useState(null);
  const [host, setHost] = useState(null);
  const close = () => setPage(null);
  return (
    <>
      <button id="open-settings" onClick={() => setPage('about')}>
        Settings
      </button>
      <ChatView
        desktopMain
        agentName="Fixture"
        initialChat={initialChat}
        harnessRevision={0}
        modelSettingsRevision={0}
        modelSettingsContainer={models}
        runtimeSettingsContainer={runtime}
        onOpenSettings={setPage}
      />
      {page && (
        <SettingsDetailContext.Provider value={{ host, closeSettings: close }}>
          <SettingsDialog
            page={page}
            onNavigate={setPage}
            onClose={close}
            extraPages={[]}
            storageSpaceAvailable={false}
            runtimeCountRef={noop}
            detailHostRef={setHost}
          >
            {page === 'models' && <div ref={setModels} />}
            {page === 'runtime' && <div ref={setRuntime} />}
          </SettingsDialog>
        </SettingsDetailContext.Provider>
      )}
    </>
  );
}

async function verify(language, replyAt) {
  window.__hhDesktopLanguage = language;
  localStorage.setItem('hh.desktop.language', language);
  initializeLanguage();
  if (document.documentElement.lang !== language) throw new Error('Unexpected display language');
  const probe = Promise.withResolvers();
  client.profiles = () => probe.promise;
  client.watch = () => ({ close: noop, refresh: noop });
  client.models = async () => [];
  client.interrupt = async () => {
    throw new Error('fixture interrupt failed');
  };
  const root = createRoot(document.querySelector('#root'));
  const click = (selector) => act(async () => document.querySelector(selector).click());
  const alerts = (selector) =>
    [...document.querySelectorAll(selector)].map((el) => el.textContent.trim());
  function expectAlerts(selector, expected) {
    const actual = alerts(selector);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(language + ' ' + selector + ': ' + JSON.stringify(actual));
    }
  }
  const settingsAlert =
    'dialog[open] [data-slot="toast"]:not([data-exiting]) [data-slot="toast-title"]';
  const chatAlert =
    'body > [data-slot="toast-region"] [data-slot="toast"]:not([data-exiting]) [data-slot="toast-title"]';
  const warning = t('desktop.chat.selectedAssistantUnavailable');
  const stopError = t('desktop.chat.stopUnconfirmed');
  const close = () => click('dialog[open] .settings-heading-actions button');
  async function openModels() {
    await click('#open-settings');
    if (document.activeElement !== document.querySelector('#settings-title'))
      throw new Error('Settings should focus its title on open');
    await navigate(t('settings.nav.models'));
    const card = document.querySelector('dialog[open] .runtime-conversation-models');
    const manage = card?.querySelector('button.settings-navigation-row');
    if (!manage?.textContent.includes(t('settings.modelSettings.customModels')) || manage.disabled)
      throw new Error('Expected custom model management in model settings');
    if (card.querySelector('.settings-form-row, select'))
      throw new Error('Unexpected conversation model selector in main chat settings');
  }
  async function navigate(label) {
    const buttons = document.querySelectorAll('.settings-sidebar nav button');
    await act(async () => [...buttons].find((button) => button.textContent === label).click());
  }
  try {
    await act(async () =>
      root.render(
        <>
          <ChatWithSettings />
          <DesktopToastLayer />
        </>,
      ),
    );
    expectAlerts(chatAlert, []);
    if (replyAt !== 'chat') await openModels();
    if (replyAt === 'after-close') await close();
    await act(async () =>
      probe.resolve([{ profileId: 'codex', kind: 'codex', availability: 'unavailable' }]),
    );
    if (replyAt === 'chat') {
      expectAlerts(chatAlert, [warning]);
      await openModels();
    }
    if (replyAt !== 'after-close') {
      expectAlerts(settingsAlert, []);
      await navigate(t('settings.nav.runtime'));
      expectAlerts(settingsAlert, [warning]);
      await navigate(t('settings.nav.models'));
      expectAlerts(settingsAlert, []);
      await close();
    }
    if (document.querySelector('dialog[open]')) throw new Error('Settings is still open');
    expectAlerts(chatAlert, []);
    await click('.stop-execution');
    expectAlerts(chatAlert, [stopError]);
    await openModels();
    expectAlerts(settingsAlert, []);
    await close();
    expectAlerts(chatAlert, [stopError]);
  } finally {
    await act(async () => root.unmount());
  }
}

async function verifyChatFeedback(language) {
  window.__hhDesktopLanguage = language;
  initializeLanguage();
  client.profiles = async () => [{ profileId: 'codex', kind: 'codex', availability: 'ready' }];
  client.models = async () => [{ id: 'fixture', name: 'Fixture' }];
  client.watch = () => ({ close: noop, refresh: noop });
  const drafts = new ConversationDrafts();
  const sent = [];
  client.send = async (_, text) => {
    sent.push(text);
    throw Error('fixture');
  };
  const messages = [
    { status: 'accepted' },
    { status: 'accepted', disposition: 'current-or-next-turn' },
    { status: 'unknown' },
    { status: 'not_supported' },
  ].map((receipt, index) => ({
    role: 'user',
    id: String(index),
    text: 'Follow-up ' + index,
    createdAt: '2026-12-10T10:00:00Z',
    steering: { runId: chat.runId, receipt },
  }));
  const root = createRoot(document.querySelector('#root'));
  try {
    await act(async () =>
      root.render(
        <>
          <ChatView
            agentName="Fixture"
            initialChat={{ ...chat, messages }}
            draftAddition={{ text: 'One more thing' }}
            composerDrafts={drafts}
            onOpenSettings={noop}
            harnessRevision={0}
            modelSettingsRevision={0}
          />
          <DesktopToastLayer />
        </>,
      ),
    );
    function expectAction(icon) {
      const action = icon === 'arrow' ? 'send' : 'stopRun';
      const buttons = document.querySelectorAll(
        '.composer button[type="submit"], .composer .stop-execution',
      );
      const [button] = buttons;
      if (
        buttons.length !== 1 ||
        button.disabled ||
        button.textContent ||
        !button.querySelector(`svg[data-icon="${icon}"]`) ||
        button.getAttribute('aria-label') !== t('desktop.chat.' + action) ||
        button.dataset.uiTooltip !==
          t('desktop.chat.' + (icon === 'arrow' ? 'sendEnter' : action)) ||
        document.querySelector('.connection-hint')
      )
        throw Error('Expected only the ' + icon + ' action');
      return button;
    }
    const setDraft = (text, attachments = []) =>
      act(async () => drafts.set(chat.conversationId, { text, attachments, references: [] }));
    expectAction('arrow');
    await setDraft('  ');
    expectAction('stop');
    await setDraft('', [{ name: 'notes.txt', path: '/tmp/notes.txt', kind: 'file' }]);
    expectAction('arrow');
    await act(async () => document.querySelector('.attachment-draft button').click());
    expectAction('stop');
    await setDraft('One more thing');
    const send = expectAction('arrow');
    const accepted =
      language === 'zh-CN'
        ? '助手已接纳追加要求'
        : 'The assistant accepted your additional instructions.';
    const expected = [
      accepted,
      accepted,
      t('desktop.steering.unknown'),
      t('desktop.steering.unsupported'),
    ];
    const statuses = () =>
      [...document.querySelectorAll('.steering-status')].map((node) => node.textContent);
    if (JSON.stringify(statuses()) !== JSON.stringify(expected))
      throw Error('Unexpected feedback: ' + statuses());
    await act(async () => send.click());
    const failure = t('desktop.chat.deliveryUnconfirmed');
    if (statuses().at(-1) !== failure || document.body.textContent.split(failure).length !== 2)
      throw Error('The send error should only appear on the message');
    await setDraft('Follow up with Enter');
    const input = document.querySelector('.composer [role="textbox"]');
    const enter = (field) =>
      act(async () =>
        field.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        ),
      );
    await enter(input);
    if (sent.length !== 2 || sent[0] !== 'One more thing' || sent[1] !== 'Follow up with Enter')
      throw Error('Click and Enter should each send one follow-up to the running chat');

    const quote = (index) =>
      act(async () => {
        const label = t('desktop.quotes.quoteMessage');
        document.querySelectorAll(`.message-actions [aria-label="${label}"]`)[index].click();
      });
    await setDraft('Compare both');
    await quote(1);
    await quote(0);
    const attempts = [];
    let reply = Promise.withResolvers();
    client.send = (_chat, _text, _id, _display, _references, quotes) => {
      attempts.push(quotes.map((q) => q.messageId));
      return reply.promise;
    };
    await act(async () => expectAction('arrow').click());
    await setDraft('Temporary edit');
    await setDraft('');
    await act(async () => reply.reject(Error('runtime_upgrade_required')));
    if (
      drafts.get(chat.conversationId).text !== 'Compare both' ||
      !document.querySelector('.draft-quote-count') ||
      document.querySelector('.sent-quote') ||
      !document.body.textContent.includes(t('desktop.chat.runtimeUpgradeRequired'))
    )
      throw Error(
        'An unsupported Runtime should restore the quoted draft and show the upgrade prompt',
      );

    reply = Promise.withResolvers();
    await act(async () => expectAction('arrow').click());
    await quote(2);
    await act(async () => reply.reject(Error('runtime_upgrade_required')));
    if (
      attempts.length !== 2 ||
      attempts.some((ids) => ids.join(',') !== '1,0') ||
      drafts.get(chat.conversationId).text ||
      document.querySelector('.draft-quote-count')?.textContent !== t('desktop.quotes.one')
    )
      throw Error('A manual retry should keep quote order and leave newer quotes alone');

    const renderGoal = (inConversation) =>
      act(async () =>
        root.render(
          <ChatView
            key="goal"
            goal={{ goalId: 'goal', title: 'Goal' }}
            agentName="Fixture"
            initialChat={{ ...chat, purpose: 'goal', messages }}
            composerDrafts={drafts}
            embedded={{
              backToChat: inConversation,
              historyOpen: false,
              onHistoryChange: noop,
              onOpenChat: noop,
            }}
            onOpenSettings={noop}
            harnessRevision={0}
            modelSettingsRevision={0}
          />,
        ),
      );
    const comments = () =>
      [...document.querySelectorAll('.draft-quote-comment')].map((node) => node.textContent);
    const deliveries = [];
    client.send = async (_id, _text, _clientId, _display, _refs, quotes) => {
      deliveries.push(quotes);
      return { messages };
    };
    for (const submit of ['Enter', 'button']) {
      await renderGoal(true);
      for (const [index, comment] of ['Drop', 'Keep'].entries()) {
        await quote(index);
        const editor = document.querySelector('.quote-editor textarea');
        editor.value = comment;
        await enter(editor);
      }
      await renderGoal(false);
      await setDraft('Compare');
      const count = document.querySelector('.draft-quote-count');
      if (count?.textContent !== t('desktop.quotes.count', { count: 2 }))
        throw Error('Docking the Goal composer hid the pending quotes');
      await act(async () => count.click());
      if (comments().join() !== 'Drop,Keep') throw Error('Missing docked previews');
      await act(async () =>
        document
          .querySelector(`.draft-quote-actions [aria-label="${t('desktop.quotes.remove')}"]`)
          .click(),
      );
      if (comments().join() !== 'Keep') throw Error('Removed the wrong quote');
      await act(async () => count.click());
      if (submit === 'Enter') await enter(document.querySelector('.reference-composer'));
      else await act(async () => expectAction('arrow').click());
      const quotes = deliveries.shift();
      if (
        deliveries.length ||
        quotes?.length !== 1 ||
        quotes[0].messageId !== '1' ||
        quotes[0].comment !== 'Keep'
      )
        throw Error(submit + ' should send only the remaining quote');
    }
  } finally {
    await act(async () => root.unmount());
  }
}

async function verifySentQuoteFocus() {
  const quote = {
    mode: 'message',
    messageId: 'earlier',
    role: 'assistant',
    text: 'Earlier answer',
    createdAt: '2026-12-10T10:00:00Z',
  };
  const initialChat = {
    ...chat,
    hasEarlier: true,
    messages: [{ id: 'reply', role: 'user', text: 'Compare', createdAt: quote.createdAt, quote }],
  };
  const root = createRoot(document.querySelector('#root'));
  const get = client.get;
  try {
    await act(async () =>
      root.render(
        <>
          <ChatWithSettings initialChat={initialChat} />
          <DesktopToastLayer />
        </>,
      ),
    );
    client.get = async () => {
      throw Error('History unavailable');
    };
    const trigger = document.querySelector('.sent-quote');
    trigger.focus();
    await act(async () => trigger.click());
    const row = document.querySelector('.sent-quote-list .draft-quote-jump');
    row.focus();
    await act(async () => row.click());
    // The popover restores focus after unmount.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    if (!document.body.textContent.includes(t('desktop.chat.originalMessageUnavailable')))
      throw Error('A failed history lookup should show the original message error');
    if (document.activeElement !== trigger)
      throw Error('A failed history lookup should return focus to the sent quote');
  } finally {
    client.get = get;
    await act(async () => root.unmount());
  }
}

async function verifyMissingRuntime(language) {
  window.__hhDesktopLanguage = language;
  localStorage.setItem('hh.desktop.language', language);
  initializeLanguage();
  client.profiles = async () => [];
  client.mainConversation = async () => undefined;
  client.watch = () => ({ close: noop, refresh: noop });
  const root = createRoot(document.querySelector('#root'));
  try {
    await act(async () =>
      root.render(
        <>
          <ChatWithSettings initialChat={null} />
          <DesktopToastLayer />
        </>,
      ),
    );
    await act(async () => document.querySelector('#open-settings').click());
    const settings = document.querySelector('dialog[open]');
    await act(async () =>
      [...settings.querySelectorAll('nav button')]
        .find((button) => button.textContent === t('settings.nav.runtime'))
        .click(),
    );
    const toast = settings.querySelector('[data-slot="toast"].toast--danger');
    const message = t('desktop.chat.noAssistant');
    if (toast?.querySelector('[data-slot="toast-title"]')?.textContent !== message)
      throw new Error('Runtime settings should show the missing assistant as a danger toast');
    await act(async () => toast.querySelector('[data-slot="toast-close"]').click());
    if (
      settings.querySelector('.settings-body').innerText.includes(message) ||
      settings.querySelector('[data-slot="toast"]:not([data-exiting])')
    )
      throw new Error('Runtime error should disappear when dismissed');
  } finally {
    await act(async () => root.unmount());
  }
}

async function verifyModelDialogBackdropAndFocus() {
  const settings = document.createElement('dialog');
  const back = document.createElement('button');
  const catalog = document.createElement('button');
  settings.append(back, catalog);
  document.body.append(settings);
  settings.showModal();
  // On macOS a pointer can open the catalog while Back still owns keyboard focus.
  back.focus();
  const root = createRoot(document.querySelector('#root'));
  try {
    await act(async () =>
      root.render(
        <SettingsFormDialog
          title="Models"
          returnFocusTo={catalog}
          onClose={() => root.render(null)}
        >
          <input aria-label="Model name" />
        </SettingsFormDialog>,
      ),
    );
    const dialog = document.querySelector('dialog.settings-form-dialog[open]');
    const input = dialog.querySelector('input');
    input.value = 'Unsaved model name';
    const gesture = (start, end) =>
      act(async () => {
        const options = { bubbles: true, pointerId: 1, isPrimary: true, clientX: 1, clientY: 1 };
        start.dispatchEvent(new PointerEvent('pointerdown', options));
        end.dispatchEvent(new PointerEvent('pointerup', options));
        // A drag between the field and backdrop can send click to their common ancestor.
        dialog.dispatchEvent(new PointerEvent('click', options));
      });
    await gesture(input, dialog);
    if (!dialog.open || input.value !== 'Unsaved model name' || document.activeElement !== input)
      throw new Error('Dragging a selection outside the dialog lost the focused draft');
    await gesture(dialog, input);
    if (!dialog.open) throw new Error('Releasing inside the dialog dismissed it');
    await gesture(dialog, dialog);
    if (dialog.open) throw new Error('Clicking the backdrop did not close the dialog');
    if (document.activeElement !== catalog) throw new Error('Focus did not return to the catalog');
  } finally {
    await act(async () => root.unmount());
    settings.close();
    settings.remove();
  }
}

async function verifyToastLifetime() {
  const root = createRoot(document.querySelector('#root'));
  const toast = (variant) =>
    document.querySelector(`[data-slot="toast"].toast--${variant}:not([data-exiting])`);
  try {
    await act(async () =>
      root.render(
        <>
          <DesktopToastLayer />
          <FeedbackToast>Saved</FeedbackToast>
          <FeedbackToast blocking>Permission required</FeedbackToast>
        </>,
      ),
    );
    if (!toast('default') || !toast('danger')) throw new Error('Unexpected toast variants');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5600)));
    if (toast('default') || !toast('danger')) throw new Error('Unexpected toast lifetime');
    await act(async () => toast('danger').querySelector('[data-slot="toast-close"]').click());
    if (toast('danger')) throw new Error('Blocking toast did not dismiss');
  } finally {
    await act(async () => root.unmount());
  }
}

window.IS_REACT_ACT_ENVIRONMENT = true;
await verifyModelDialogBackdropAndFocus();
await verifyToastLifetime();
for (const language of ['zh-CN', 'en']) {
  for (const replyAt of ['chat', 'settings', 'after-close']) await verify(language, replyAt);
  await verifyMissingRuntime(language);
  await verifyChatFeedback(language);
  await verifySentQuoteFocus();
}
document.documentElement.dataset.verification = 'passed';
