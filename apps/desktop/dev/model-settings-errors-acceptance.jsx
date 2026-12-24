import { ModelSettingsPanel } from '../src/renderer/pages/models/model-settings.js';
import { DesktopToastLayer, FeedbackToast } from '../src/renderer/ui/result-toast.js';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '../src/renderer/pages/chat/chat';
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

const lightweightModels = [
  {
    selection: { configurationId: 'bfc42657-7687-44b4-b997-c983691fc8dd', model: 'flash' },
    label: 'Saved Flash',
  },
  { selection: { profileId: 'codex', model: 'mini' }, label: 'Native Mini' },
  { selection: { accountProviderId: 'edition', model: 'fast' }, label: 'Account Fast' },
];
let titleModel = null;
let availableTitleModels = lightweightModels;
let rejectTitleSave = false;
const titleWrites = [];
client.sidechatTitleSettings = async () => ({ model: titleModel });
client.outputReviewModels = async () => ({ options: availableTitleModels, incomplete: false });
client.saveSidechatTitleSettings = async (input) => {
  if (rejectTitleSave) {
    rejectTitleSave = false;
    throw Error('unavailable');
  }
  titleWrites.push(input);
  titleModel = input.model;
  return input;
};

async function verifyTitleModel(language) {
  localStorage.setItem('hh.desktop.language', language);
  initializeLanguage();
  client.profiles = async () => [{ profileId: 'codex', kind: 'codex', availability: 'ready' }];
  client.models = async () => [];
  client.watch = () => ({ close: noop, refresh: noop });
  const label = language === 'en' ? 'Side chat title model' : '旁聊标题模型';
  const follow = language === 'en' ? 'Use the first-turn model' : '使用首轮对话的模型';
  const root = createRoot(document.querySelector('#root'));
  const press = (element) => act(async () => element.click());
  async function open() {
    await press(document.querySelector('#open-settings'));
    await press(
      [...document.querySelectorAll('dialog[open] nav button')].find(
        (button) => button.textContent === t('settings.nav.models'),
      ),
    );
    const row = [...document.querySelectorAll('dialog[open] .settings-form-row')].find(
      (item) => item.querySelector('h3')?.textContent === label,
    );
    if (!row) throw Error('Missing ' + label + ' under Settings → Models');
    const select = row.querySelector('select');
    if (!select) throw Error('Missing model selector');
    return select;
  }
  async function selectOption(select, optionLabel) {
    const choice = [...select.options].find((option) => option.text === optionLabel);
    if (!choice) throw Error('Missing title model choice ' + optionLabel);
    await act(async () => {
      select.value = choice.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  try {
    await act(async () => root.render(<ChatWithSettings />));
    const select = await open();
    if (select.selectedOptions[0]?.text !== follow) throw Error('Missing first-turn model default');
    for (const model of lightweightModels) await selectOption(select, model.label);
    await press(document.querySelector('dialog[open] .settings-heading-actions button'));
    const reopened = await open();
    if (reopened.selectedOptions[0]?.text !== 'Account Fast')
      throw Error('Title model was not restored');
    rejectTitleSave = true;
    await selectOption(reopened, follow);
    if (reopened.selectedOptions[0]?.text !== 'Account Fast')
      throw Error('Unconfirmed save changed the persisted choice');
    await press(document.querySelector('dialog[open] .settings-heading-actions button'));
    availableTitleModels = [];
    const unavailable = await open();
    if (unavailable.selectedOptions[0]?.text !== 'fast')
      throw Error('Missing saved choice when the catalog is empty');
    await selectOption(unavailable, follow);
    const expected = [
      ...lightweightModels.map(({ selection }) => ({ model: selection })),
      { model: null },
    ];
    if (JSON.stringify(titleWrites.splice(0)) !== JSON.stringify(expected))
      throw Error('Incorrect title model save or reset');
  } finally {
    availableTitleModels = lightweightModels;
    await act(async () => root.unmount());
  }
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
    const buttons = document.querySelectorAll('.settings-sidebar nav button');
    await act(async () =>
      [...buttons].find((button) => button.textContent === t('settings.nav.models')).click(),
    );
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

async function verifyModelDialogReturnFocus() {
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
        <SettingsFormDialog title="Models" returnFocusTo={catalog} onClose={noop}>
          Models
        </SettingsFormDialog>,
      ),
    );
    await act(async () => root.render(null));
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

async function verifyModelSetup(language) {
  localStorage.setItem('hh.desktop.language', language);
  initializeLanguage();
  const root = createRoot(document.querySelector('#root'));
  let rows = [];
  let changes = 0;
  let attempts = 0;
  let imports = 0;
  const pendingSave = Promise.withResolvers();
  const pendingImport = Promise.withResolvers();
  let saves = 0;
  const previous = {
    modelConfigurations: client.modelConfigurations,
    discoverGptModels: client.discoverGptModels,
    importGptModels: client.importGptModels,
    saveModelConfiguration: client.saveModelConfiguration,
  };
  client.modelConfigurations = async () => rows;
  client.discoverGptModels = async (credential) => {
    if (credential.apiKey === 'test-key' && credential.baseUrl === 'https://api.openai.com/v1')
      return ['first'];
    if (credential.configurationId !== 'saved') throw Error('Expected saved credential');
    if (++attempts === 1) throw Error('unavailable');
    return ['existing', 'first', 'second'];
  };
  client.saveModelConfiguration = async (row) => {
    saves++;
    if (
      row.model !== 'current' ||
      row.apiKey !== 'new-key' ||
      row.baseUrl !== 'https://example.org/v2'
    )
      throw Error('Stale save');
    await pendingSave.promise;
    const { apiKey, ...configuration } = row;
    rows = [...rows, { ...configuration, hasApiKey: !!apiKey }];
  };
  client.importGptModels = async (credential, ids) => {
    if (credential.configurationId !== 'saved' || ids.join(',') !== 'first,second')
      throw Error('Invalid selection');
    if (++imports === 1) throw Error('unavailable');
    await pendingImport.promise;
    rows = [...rows, ...ids.map((id) => ({ ...rows[0], id, name: id, model: id }))];
    return { added: 2 };
  };
  try {
    rows = [
      {
        id: 'saved',
        name: 'Existing',
        model: 'existing',
        protocol: 'responses',
        baseUrl: 'https://api.openai.com/v1',
        hasApiKey: true,
      },
    ];
    const panel = { protocols: ['responses', 'chat-completions'], onChanged: () => changes++ };
    await act(async () =>
      root.render(
        <>
          <DesktopToastLayer />
          <ModelSettingsPanel
            {...panel}
            dialog={{
              onClose: () => {
                throw Error('Closed parent');
              },
            }}
          />
        </>,
      ),
    );
    const dialog = document.querySelector('dialog[open]');
    const single = () => {
      if (!dialog.open || document.querySelectorAll('dialog[open]').length !== 1)
        throw Error('Expected one persistent model dialog');
    };
    const button = (key) =>
      [...dialog.querySelectorAll('button')].find((b) => b.textContent === t(key));
    const press = async (element) => {
      await act(async () => element.click());
      single();
    };
    const tick = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    await press(button('settings.modelSettings.manageModels'));
    await press(button('settings.modelSettings.addModel'));
    if (
      !dialog.querySelector('input[type=password]') ||
      !dialog.querySelector('[type=submit]').disabled
    )
      throw Error('Expected key input');
    const password = () => dialog.querySelector('input[type=password]');
    const enter = (input, value) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    const normalDiscovery = client.discoverGptModels;
    const requests = [];
    client.discoverGptModels = (credential) =>
      new Promise((resolve, reject) => requests.push({ credential, resolve, reject }));
    const verify = async () => {
      const count = requests.length;
      await press(button('settings.modelSettings.verifyKeyAndGetModels'));
      if (requests.length !== count + 1) throw Error('Expected a new discovery');
      return requests.at(-1);
    };
    const add = () => press(button('settings.modelSettings.addModel'));
    const toImport = () => press(button('settings.modelSettings.importGpt'));
    const cancel = () => press(button('desktop.action.cancel'));
    const submit = () => dialog.querySelector('[type=submit]');
    const pointerDown = (target) =>
      target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    const releaseOnBackdrop = async () => {
      dialog.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      await press(dialog);
    };
    const checkWriteLock = async (switchKey) => {
      if (
        !submit().disabled ||
        !button(switchKey).disabled ||
        !button('desktop.action.cancel').disabled
      )
        throw Error('Write controls unlocked');
      await press(submit());
      pointerDown(dialog);
      await releaseOnBackdrop();
      if (!button(switchKey)?.disabled) throw Error('Backdrop dismissed a pending write');
    };
    const choose = async (label, text) => {
      const trigger = [...dialog.querySelectorAll('[role=combobox]')].find(
        (b) => b.getAttribute('aria-label') === t(label),
      );
      await act(async () => {
        trigger.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
        );
      });
      const option = [...dialog.querySelectorAll('[role=option]')].find(
        (o) => o.textContent === text,
      );
      if (!option) throw Error('Missing option ' + text);
      await act(async () => {
        option.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        );
      });
      single();
    };
    await enter(password(), 'add-key');
    const firstAdd = await verify();
    const errorShown = (key) =>
      [...dialog.querySelectorAll('[data-slot=toast]:not([data-exiting])')].some((el) =>
        el.textContent.includes(t('settings.modelSettings.' + key)),
      );

    const blocked = [
      password(),
      dialog.querySelector('[role=combobox]'),
      button('desktop.action.cancel'),
      button('settings.modelSettings.importGpt'),
    ].map((el) => el?.disabled ?? 'missing');
    if (blocked.some(Boolean))
      throw Error('Pending discovery blocked key, provider, cancel, import: ' + blocked);
    // The new view can shrink under a pointer that started inside the form.
    pointerDown(button('settings.modelSettings.importGpt'));
    await toImport();
    await releaseOnBackdrop();
    if (!button('settings.modelSettings.addModel') || !password())
      throw Error('Changing modes dismissed the form');
    await tick();
    const saved = requests.at(-1);
    if (saved.credential.configurationId !== 'saved') throw Error('Expected saved credential');
    await act(async () => saved.resolve(['one', 'two']));
    const choices = () => [...dialog.querySelectorAll('input[type=checkbox]')];
    await press(choices()[0]);
    await press(choices()[1]);
    await act(async () => firstAdd.resolve(['stale']));
    if (choices().filter((c) => c.checked).length !== 2) throw Error('Import selection lost');
    await add();
    if (password().value !== 'add-key' || !button('settings.modelSettings.verifyKeyAndGetModels'))
      throw Error('Stale add result');
    const sameInput = await verify();
    await toImport();
    if (choices().filter((c) => c.checked).length !== 2) throw Error('Missing restored selection');
    await add();
    const beforeProvider = await verify();
    await act(async () => sameInput.reject(Error('late')));
    if (!submit().disabled || !dialog.textContent.includes(t('settings.modelSettings.loadingGpt')))
      throw Error('Late failure stopped loading');
    if (errorShown('gptDiscoveryFailed')) throw Error('Stale error while loading');
    await choose('settings.modelSettings.provider', 'DeepSeek');
    if (password().value) throw Error('Provider retained key');
    await enter(password(), 'deep-key');
    const deepSeek = await verify();
    await choose(
      'settings.modelSettings.provider',
      t('settings.modelSettings.customCompatibleService'),
    );
    if (password().value) throw Error('Custom provider retained key');
    const url = dialog.querySelector('input[type=url]');
    await enter(url, 'https://other.example/v1');
    await enter(password(), 'other-key');
    await enter(url, 'https://example.org/v1');
    if (password().value) throw Error('New host retained key');
    await enter(password(), 'custom-key');
    const oldKey = await verify();
    await enter(password(), 'new-key');
    const oldUrl = await verify();
    await enter(url, 'https://example.org/v2');
    const latest = await verify();
    if (
      latest?.credential.baseUrl !== 'https://example.org/v2' ||
      latest.credential.apiKey !== 'new-key'
    )
      throw Error('Wrong custom query');
    await act(async () => latest.resolve([]));
    await act(async () => oldUrl.resolve(['old-url']));
    if (!errorShown('noAvailableModels') || !button('settings.modelSettings.verifyKeyAndGetModels'))
      throw Error('Late result replaced current error');
    const retry = await verify();
    await act(async () => retry.resolve(['current']));
    await choose('settings.modelSettings.modelId', 'current');
    await act(async () => {
      oldKey.reject(Error('old-key'));
      deepSeek.resolve(['old-provider']);
      beforeProvider.resolve(['old-mode']);
    });
    await toImport();
    await add();
    if (
      errorShown('gptDiscoveryFailed') ||
      !dialog.textContent.includes('current') ||
      submit().disabled
    )
      throw Error('Lost current model');
    await press(submit());
    await checkWriteLock('settings.modelSettings.importGpt');
    await act(async () => pendingSave.resolve());
    if (saves !== 1 || changes !== 1 || dialog.querySelectorAll('.model-row-edit').length !== 2)
      throw Error('Save did not refresh once');
    await add();
    if (password().value) throw Error('Save retained key');
    await enter(password(), 'cancel-key');
    const abandoned = await verify();
    await cancel();
    await act(async () => abandoned.resolve(['cancelled']));
    await add();
    if (password().value) throw Error('Cancel retained key');
    await toImport();
    await tick();
    const oldImport = requests.at(-1);
    await add();
    await toImport();
    await tick();
    const currentImport = requests.at(-1);
    if (oldImport === currentImport) throw Error('Expected fresh saved-key discovery');
    await act(async () => currentImport.resolve(['new-import']));
    await press(choices()[0]);
    await act(async () => oldImport.resolve(['late-import']));
    if (!choices()[0]?.checked || !dialog.textContent.includes('new-import'))
      throw Error('Stale import');
    await enter(password(), 'import-only');
    await add();
    if (password().value) throw Error('Import key leaked into Add');
    await toImport();
    if (password().value !== 'import-only' || choices().length) throw Error('Wrong import draft');
    await cancel();
    await add();
    client.discoverGptModels = normalDiscovery;
    const input = password();
    await enter(input, 'test-key');
    await press(button('settings.modelSettings.verifyKeyAndGetModels'));
    if (!button('settings.modelSettings.saveModel')?.disabled)
      throw Error('Expected model selection');
    await press(button('settings.App.back'));
    if (input.value !== 'test-key' || !button('settings.modelSettings.verifyKeyAndGetModels'))
      throw Error('Back lost the key');

    await press(button('desktop.action.cancel'));
    await tick();
    if (document.activeElement !== button('settings.modelSettings.addModel'))
      throw Error('Lost Add focus');
    if (!dialog.querySelector('.model-row-edit')) throw Error('Lost management view');
    await press(dialog.querySelector('.model-row-edit'));
    await act(async () => {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    single();
    await press(button('settings.modelSettings.importGpt'));
    await tick();
    await press(button('settings.modelSettings.gptRetry'));
    await tick();
    const boxes = dialog.querySelectorAll('input[type=checkbox]');
    if (!boxes[0]?.disabled) throw Error('Expected existing model disabled');
    await press(boxes[1]);
    await press(boxes[2]);
    await press(dialog.querySelector('[type=submit]'));
    if (changes !== 1 || !boxes[1].checked || !boxes[2].checked)
      throw Error('Lost selection on failure');
    await press(dialog.querySelector('[type=submit]'));
    await checkWriteLock('settings.modelSettings.addModel');
    await act(async () => pendingImport.resolve());
    if (changes !== 2 || imports !== 2 || dialog.querySelectorAll('.model-row-edit').length !== 4)
      throw Error('Import did not refresh');
    await press(button('settings.App.back'));
    if (dialog.querySelector('.model-row-edit')) throw Error('Expected setup view');
    await press(button('settings.modelSettings.importGpt'));
    await press(button('desktop.action.cancel'));
    await add();
    pointerDown(password());
    await releaseOnBackdrop();
    if (!password()) throw Error('Dragging out of an input dismissed the form');
    pointerDown(dialog);
    await releaseOnBackdrop();
    if (password() || !button('settings.modelSettings.addModel'))
      throw Error('Backdrop click did not return to setup');
    await act(async () => root.render(<ModelSettingsPanel key="inline" {...panel} actionsOnly />));
    await act(async () =>
      document.querySelector('.model-settings-actions button:last-child').click(),
    );
    if (document.querySelectorAll('dialog[open]').length !== 1)
      throw Error('Expected standalone form');
    await act(async () => document.querySelector('dialog[open] footer button').click());
    if (document.querySelector('dialog[open]')) throw Error('Standalone cancel left dialog open');
  } finally {
    await act(async () => root.unmount());
    Object.assign(client, previous);
  }
}

window.IS_REACT_ACT_ENVIRONMENT = true;
await verifyModelDialogReturnFocus();
await verifyToastLifetime();
for (const language of ['zh-CN', 'en']) {
  await verifyModelSetup(language);
  await verifyTitleModel(language);
  for (const replyAt of ['chat', 'settings', 'after-close']) await verify(language, replyAt);
  await verifyMissingRuntime(language);
}
document.documentElement.dataset.verification = 'passed';
