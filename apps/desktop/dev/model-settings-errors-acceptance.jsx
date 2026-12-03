import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '../src/renderer/chat';
import { client } from '../src/renderer/chat-client';
import { SettingsDetailContext } from '../src/renderer/components';
import { initializeLanguage, t } from '../src/renderer/locale';
import { SettingsDialog } from '../src/renderer/settings';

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
function ChatWithSettings() {
  const [page, setPage] = useState(null);
  const [models, setModels] = useState(null);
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
        initialChat={chat}
        harnessRevision={0}
        modelSettingsRevision={0}
        modelSettingsContainer={models}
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
  const settingsAlert = 'dialog[open] .settings-body [role="alert"]';
  const chatAlert = '.chat-header-controls [role="alert"]';
  const warning = t('desktop.chat.selectedAssistantUnavailable');
  const stopError = t('desktop.chat.stopUnconfirmed');
  const close = () => click('dialog[open] .settings-heading-actions button');
  async function openModels() {
    await click('#open-settings');
    const buttons = document.querySelectorAll('.settings-sidebar nav button');
    await act(async () =>
      [...buttons].find((button) => button.textContent === t('settings.nav.models')).click(),
    );
  }
  try {
    await act(async () => root.render(<ChatWithSettings />));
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
      expectAlerts(settingsAlert, [warning]);
      await close();
    }
    if (document.querySelector('dialog[open]')) throw new Error('Settings is still open');
    expectAlerts(chatAlert, []);
    await click('.stop-execution');
    expectAlerts(chatAlert, [stopError]);
    await openModels();
    expectAlerts(settingsAlert, [warning]);
    await close();
    expectAlerts(chatAlert, [stopError]);
  } finally {
    await act(async () => root.unmount());
  }
}

window.IS_REACT_ACT_ENVIRONMENT = true;
for (const language of ['zh-CN', 'en']) {
  for (const replyAt of ['chat', 'settings', 'after-close']) await verify(language, replyAt);
}
document.documentElement.dataset.verification = 'passed';
