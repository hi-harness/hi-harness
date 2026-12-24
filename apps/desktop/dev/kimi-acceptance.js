import { client } from '../src/renderer/host/chat-client.js';

const kind = 'kimi';
const profileId = 'kimi';
const DOCS_URL = 'https://moonshotai.github.io/kimi-code/en/guides/getting-started.html';
const alpha = {
  id: 'alpha',
  name: 'Alpha Model',
  source: 'native',
  reasoningEfforts: ['low', 'high', 'max'],
  defaultReasoningEffort: 'high',
};
const beta = {
  id: 'beta',
  name: 'Beta Model',
  source: 'native',
  reasoningEfforts: ['on', 'off'],
  defaultReasoningEffort: 'off',
};

let chat;
let selection;
let emitSnapshot;
let missingResolved = false;

export function isKimiAcceptance(screen, mode) {
  return (
    screen === 'kimi-chat' ||
    mode === 'kimi-only' ||
    mode === 'kimi-missing' ||
    mode === 'kimi-auth'
  );
}

export function configureKimi(screen, mode) {
  const unavailableReason =
    mode === 'kimi-missing'
      ? 'No usable Kimi Code CLI installation was found'
      : mode === 'kimi-auth'
        ? 'Kimi Code CLI authentication required (model_authorization_failed). Run `kimi login` on the Runtime host and verify your subscription or account access.'
        : undefined;

  const kimiProfile = () => ({
    kind,
    profileId,
    hostId: 'local',
    availability:
      screen === 'kimi-chat' || mode === 'kimi-only' || (mode === 'kimi-missing' && missingResolved)
        ? 'ready'
        : 'unavailable',
    ...(unavailableReason && !(mode === 'kimi-missing' && missingResolved)
      ? { unavailableReason }
      : {}),
  });

  if (screen === 'kimi-chat') {
    chat = {
      conversationId: 'kimi-chat-fixture',
      kind,
      profileId,
      purpose: 'main',
      model: { id: alpha.id, reasoningEffort: 'high' },
      permission: 'ask',
      messages: [],
      events: [],
      runs: [],
      status: 'succeeded',
      canSend: true,
    };
    Object.assign(client, {
      profiles: async (requestedKind, view) =>
        requestedKind === kind || view === 'selection' ? [kimiProfile()] : [],
      models: async (id) => (id === profileId ? [alpha, beta] : []),
      harnessInstallations: async () => ({
        canManage: true,
        codex: false,
        pi: false,
        openclaw: false,
        opencode: false,
        'claude-code': false,
        antigravity: false,
        gemini: false,
        dsh: false,
      }),
      watch: (_id, options) => {
        emitSnapshot = options?.onSnapshot;
        return { close() {}, refresh() {} };
      },
      get: async () => chat,
      selectRuntime: async (id, input) => {
        if (id !== chat.conversationId || input.profileId !== profileId) {
          throw Error('Unexpected Kimi conversation selection');
        }
        selection = input.model;
        return (chat = { ...chat, model: selection });
      },
    });
    return chat;
  }

  Object.assign(client, {
    profiles: async (requestedKind, view) => {
      if (requestedKind === kind) return [kimiProfile()];
      if (view === 'selection') return mode === 'kimi-only' ? [kimiProfile()] : [];
      return [];
    },
    models: async (id) => (id === profileId && mode === 'kimi-only' ? [alpha, beta] : []),
    harnessInstallProgress: async () =>
      mode === 'kimi-only'
        ? [
            {
              kind: 'dsh',
              attemptId: 'other-runtime',
              phase: 'downloading',
              download: {
                totalKind: 'estimated',
                receivedBytes: 500,
                totalBytes: 1000,
                bytesPerSecond: 100,
              },
            },
          ]
        : [],
    harnessInstallations: async () => ({
      canManage: true,
      codex: false,
      pi: false,
      openclaw: false,
      opencode: false,
      'claude-code': false,
      antigravity: false,
      gemini: false,
      dsh: false,
    }),
    harnessInstallation: async () => {
      throw Error('Kimi must not call managed harnessInstallation');
    },
    installHarness: async () => {
      throw Error('Kimi has no managed installer');
    },
  });
  return null;
}

export async function verifyKimi(screen, mode, waitFor, changeLanguage, releaseSwitch) {
  const text = () => document.body.innerText;
  const findByText = (selector, label) =>
    [...document.querySelectorAll(selector)].find((el) => el.textContent.includes(label));
  const assertNoInstallAction = (container = document) => {
    const buttons = [...container.querySelectorAll('button')];
    const installButton = buttons.find((button) =>
      /^(安装|Install|Install CLI|安装 CLI)$/i.test(button.textContent.trim()),
    );
    if (installButton)
      throw Error('Unexpected managed install button for Kimi: ' + installButton.textContent);
  };
  const closeToast = () =>
    document.querySelector(
      'button[data-slot="toast-close-button"], button[data-slot="toast-close"], button[aria-label="Close toast"]',
    );

  if (screen === 'onboarding' && mode === 'kimi-auth') {
    const row = () => document.querySelector('.gd-item[data-id="kimi"]');
    const status = () => row()?.querySelector('.gd-model')?.textContent;
    await waitFor(() => status() === '需登录');
    assertNoInstallAction(row());
    if (row().querySelector('input[type="radio"]:enabled'))
      throw Error('Signed-out Kimi is selectable');
    (await waitFor(() => row()?.querySelector('.gd-action'))).click();
    await waitFor(() => row()?.textContent.includes('kimi login'));
    await changeLanguage('en');
    await waitFor(() => status() === 'Needs sign-in');
    assertNoInstallAction(row());
    return;
  }

  if (screen === 'onboarding' && mode === 'kimi-only') {
    const findKimiRadio = () =>
      document.querySelector('.gd-item[data-id="kimi"] input[type="radio"]:enabled');
    const radio = await waitFor(findKimiRadio);
    if (document.querySelectorAll('input[name=guide-runtime]:enabled').length !== 1) {
      throw Error('Expected Kimi to be the only selectable runtime in onboarding');
    }
    const kimiRow = radio.closest('.gd-item') ?? radio;
    await waitFor(() =>
      document.querySelector('.gd-item[data-id="dsh"] [role=progressbar][aria-valuenow="50"]'),
    );
    if (kimiRow.querySelector('[role=progressbar]')) throw Error('DSH transfer leaked to Kimi');
    assertNoInstallAction(kimiRow);
    radio.click();
    await waitFor(() => findKimiRadio()?.checked);
    await changeLanguage('en');
    const enRadio = await waitFor(() => findKimiRadio());
    if (!enRadio.checked) {
      throw Error('Kimi selection was not preserved across language change');
    }
    assertNoInstallAction(enRadio.closest('.gd-item') ?? enRadio);
    return;
  }

  const findKimiEntry = () => document.querySelector('.rt-row[data-runtime="kimi"]');
  const findKimiRow = () => findKimiEntry()?.querySelector('.settings-list-row');
  const inspector = () => document.querySelector('.runtime-inspector[data-kind="kimi"]');
  if (screen === 'runtime') {
    assertNoInstallAction(await waitFor(findKimiEntry));
  }

  if (screen === 'runtime' && mode === 'kimi-only') {
    const selector = () => document.querySelector('.runtime-toolbar .ui-select');
    const enter = (el) =>
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    await waitFor(() => findKimiEntry()?.dataset.ready === 'true');
    await waitFor(() =>
      document.querySelector('.rt-row[data-runtime="dsh"] [role=progressbar][aria-valuenow="50"]'),
    );
    if (findKimiEntry().querySelector('[role=progressbar]'))
      throw Error('DSH transfer leaked to Kimi');
    enter(await waitFor(selector));
    enter(await waitFor(() => findByText('[role=option]', 'Kimi Code CLI')));
    await waitFor(() => releaseSwitch && releaseSwitch());
    await waitFor(() => selector()?.textContent.includes('Kimi Code CLI'));
    await changeLanguage('en');
    await waitFor(() => selector()?.textContent.includes('Kimi Code CLI'));
    (await waitFor(findKimiRow)).click();
    await waitFor(() =>
      inspector()?.querySelector('.rt-identity .ready')?.textContent.includes('Available'),
    );
    const drawer = await waitFor(inspector);
    assertNoInstallAction(drawer);
    if (!drawer.textContent.includes('kimi login')) throw Error('Missing kimi login command');
    if (!drawer.querySelector(`a[href="${DOCS_URL}"]`)) {
      throw Error('Missing Kimi getting-started documentation link');
    }
    if (!drawer.textContent.includes('Listing models does not confirm prompt access')) {
      throw Error('Missing model discovery caveat');
    }
    return;
  }

  if (screen === 'runtime' && mode === 'kimi-missing') {
    assertNoInstallAction(findKimiEntry());
    (await waitFor(findKimiRow)).click();
    await waitFor(() => text().includes('未检测到可用的 Kimi Code CLI'));
    const drawer = await waitFor(inspector);
    assertNoInstallAction(drawer);
    if (!drawer.querySelector(`a[href="${DOCS_URL}"]`)) {
      throw Error('Missing Kimi getting-started documentation link');
    }
    await waitFor(() => text().includes('单独安装'));
    await changeLanguage('en');
    await waitFor(
      () =>
        text().includes('No usable Kimi Code CLI was found') &&
        text().includes('installed separately'),
    );
    const dismiss = await waitFor(closeToast);
    dismiss.click();
    missingResolved = true;
    (await waitFor(() => document.querySelector('.rt-refresh:not(:disabled)'))).click();
    await waitFor(() => inspector()?.textContent.includes('Available'));
    return;
  }

  if (screen === 'runtime' && mode === 'kimi-auth') {
    (await waitFor(findKimiRow)).click();
    await waitFor(() => text().includes('需要授权或检查账号权限'));
    const drawer = await waitFor(inspector);
    assertNoInstallAction(drawer);
    if (drawer.querySelector('input[type="password"]')) {
      throw Error('Kimi must not request API keys');
    }
    if (!drawer.textContent.includes('kimi login')) throw Error('Missing kimi login guidance');
    if (!drawer.textContent.includes('成功列出模型不代表当前账号一定可以发起对话')) {
      throw Error('Missing Chinese model discovery caveat');
    }
    await changeLanguage('en');
    await waitFor(
      () =>
        text().includes('Kimi Code CLI requires sign-in or account access') &&
        text().includes('Copy command'),
    );
    return;
  }

  if (screen === 'kimi-chat') {
    const picker = () =>
      document.querySelector('.composer-model .model-picker-trigger:not(:disabled)');
    const choice = (name) =>
      [...document.querySelectorAll('.model-picker-choice')].find((el) =>
        el.textContent.includes(name),
      );
    const levels = () => [
      ...document.querySelectorAll('.model-picker-levels button:not(:disabled)'),
    ];

    (await waitFor(() => picker()?.textContent.includes('Alpha Model') && picker())).click();
    (await waitFor(() => levels().find((el) => el.textContent.trim() === '最高'))).click();
    await waitFor(() => selection?.id === 'alpha' && selection.reasoningEffort === 'max');

    (await waitFor(() => choice('Beta Model'))).click();
    await waitFor(() => selection?.id === 'beta' && selection.reasoningEffort === 'off');
    await waitFor(
      () =>
        levels().some((el) => el.textContent.trim() === '关闭') &&
        levels().some((el) => el.textContent.trim() === '开启'),
    );
    levels()
      .find((el) => el.textContent.trim() === '开启')
      .click();
    await waitFor(() => selection?.id === 'beta' && selection.reasoningEffort === 'on');

    const panel = document.querySelector('.model-picker-panel');
    if (panel) panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => !document.querySelector('.model-picker-panel'));

    const editor = () => document.querySelector('.reference-composer[contenteditable="true"]');
    const el = await waitFor(editor);
    const draft = 'Draft before locale switch';
    el.focus();
    el.textContent = draft;
    el.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: draft }),
    );
    await waitFor(
      () => editor()?.textContent === draft && editor()?.getAttribute('data-empty') === 'false',
    );

    await changeLanguage('en');
    await waitFor(
      () => picker()?.textContent.includes('Beta Model') && picker()?.textContent.includes('On'),
    );
    if (editor()?.textContent !== draft) throw Error('Composer draft was lost on language switch');

    if (typeof emitSnapshot !== 'function') throw Error('Chat watch callback was not registered');
    emitSnapshot({
      ...chat,
      runId: 'kimi-auth-run-1',
      status: 'failed',
      failureReason: 'model_authorization_failed',
    });
    await waitFor(
      () =>
        text().includes('Kimi Code CLI authorization failed') &&
        text().includes('kimi login') &&
        text().includes('Open runtime settings'),
    );
    await changeLanguage('zh-CN');
    await waitFor(
      () =>
        text().includes('Kimi Code CLI 授权失败') &&
        text().includes('kimi login') &&
        editor()?.textContent === draft,
    );
  }
}
