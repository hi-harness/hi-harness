import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import { DiagnosticsDialog } from '../src/renderer/pages/diagnostics/diagnostics.js';
import { useChannelAuthorization } from '../src/renderer/pages/connections/channel-authorization.js';
import { IngestionPanel } from '../src/renderer/pages/connections/ingestion.js';
import { TaskConfirmationHistory, TriggerSource } from '../src/renderer/pages/chat/chat.js';
import { referenceDisplayTitle } from '../src/renderer/pages/chat/messages/message-references.js';
import {
  StorageSpacePanel,
  useStorageSpace,
} from '../src/renderer/pages/settings/storage/storage-space.js';
import { SchedulesPanel } from '../src/renderer/pages/schedules/schedules.js';
import { mount as mountDingTalk } from '../../../plugins/channels/dingtalk/ui/index.js';
import { mount as mountFeishu } from '../../../plugins/channels/feishu/ui/index.js';
import { mediaModelForm } from '../../../packages/plugin-sdk/src/media-model-form.js';
import { desktopLanguage } from '../src/renderer/i18n/locale.js';
import { client, ingestionClient, runtimeConnection } from '../src/renderer/host/chat-client.js';
import { saveDesktopLanguage, useDesktopLanguage } from '../src/renderer/i18n/locale.js';
import { DesktopToastLayer } from '../src/renderer/ui/result-toast.js';
import { ItemsPage } from '../src/renderer/pages/goals/items-page.js';
import { SkillsPanel } from '../src/renderer/pages/skills/skills.js';
import { HarnessSettingsPanel } from '../src/renderer/pages/harnesses/harness-settings.js';

const connected = { reconnecting: false, revision: 0 };
runtimeConnection.getSnapshot = () => connected;

const tasks = [
  ['open', 'human', '用户写的任务'],
  ['in_progress', 'human', 'In-flight task'],
  ['awaiting_confirmation', 'agent', 'Approval task'],
  ['open', 'agent', 'Agent task'],
  ['done', 'human', 'Completed task'],
  ['closed', 'agent', 'Closed task'],
].map(([state, worker, title], index) => ({
  taskId: String(index),
  state,
  worker,
  title,
  description: '用户写的描述',
  conversationId: 'fixture',
  goalId: null,
  blockedBy: [],
  dependsOn: [],
  doneWhen: [],
  revision: 1,
}));
const confirmationId = '636e3b59-f3ae-4eeb-aec3-7d32b9917889';
tasks[2].confirmation = {
  confirmationId,
  question: '批准发布说明？',
  context: '这是用户原文。',
  recommendation: '保留现有内容。',
  nextAction: '交给原任务继续处理。',
};
const mode = new URLSearchParams(location.search).get('case');
const taskRows = mode === 'empty' ? [] : tasks;
const taskGroups = {
  needs_me: { open: [2, 0, 1] },
  human: { open: [0, 1], done: [4] },
  agent: { open: [2, 3], closed: [5] },
  all: { open: [0, 1, 2, 3], done: [4], closed: [5] },
};
const taskRequests = [];
const confirmationRequests = [];
let failedOperations = 0;
const profile = (kind, availability) => ({ kind, profileId: kind, availability });
let rejectSkillInstall;
Object.assign(client, {
  installSkill: () =>
    new Promise((_, reject) => {
      rejectSkillInstall = reject;
    }),
  skills: async () => ({
    items: [
      {
        name: 'hh-goal',
        source: 'builtin',
        description:
          '管理目标的创建、推进、调整和汇报；持续托付、工作事件、协作请求与本人待办适用。按当前场景加载相关指南，查询和临时协作不要求创建目标。',
        enabled: true,
      },
      { name: 'hh-goal', source: 'workspace', description: '用户自定义技能说明', enabled: true },
      { name: 'imported-skill', source: 'workspace', description: '第三方技能说明', enabled: true },
    ],
  }),
  allTasks: async (cursor, limit, filter, group) => {
    taskRequests.push([cursor, limit, filter, group]);
    if (cursor !== undefined || limit !== 20 || !Object.hasOwn(taskGroups, filter))
      throw Error('Unexpected Tasks request');
    return {
      items: mode === 'empty' ? [] : (taskGroups[filter][group] ?? []).map((id) => tasks[id]),
    };
  },
  setTaskState: async () => {
    failedOperations += 1;
    throw Error('fixture');
  },
  confirmTask: async (taskId, reply) => {
    confirmationRequests.push([taskId, reply]);
    failedOperations += 1;
    throw Error('fixture');
  },
  taskCounts: async () => ({
    items: taskRows.map(({ worker, state }) => ({ worker, state, count: 1 })),
  }),
  profiles: async (kind) => {
    if (kind === 'opencode' && mode === 'error') throw Error('fixture');
    if (kind === 'openclaw') return [];
    return [profile(kind, kind === 'opencode' ? 'unavailable' : 'ready')];
  },
  harnessInstallations: async () => ({
    canManage: true,
    openclaw: false,
    opencode: true,
    pi: true,
    codex: true,
  }),
  codexInstallation: async () => ({
    cliAvailability: 'available',
    loginStatus: 'signedOut',
    currentVersion: '1.0.0',
    recommendedVersion: null,
    helperFailures: [],
  }),
  installHarness: async () => {
    failedOperations += 1;
    await new Promise((resolve) => setTimeout(resolve, 200));
    throw Error('harness_install_failed');
  },
});

const root = document.querySelector('#root');
const screen = new URLSearchParams(location.search).get('screen') ?? 'tasks';
const activityGoal = { goalId: 'goal', title: '原始目标', state: 'active', revision: 1 };
const timestamp = '2026-10-01T00:00:00Z';
const incoming = {
  eventId: 'event',
  received: {
    event: { timestamp, client: { app: 'fixture-source', detail: {} }, body: '外部内容' },
    receive_timestamp: timestamp,
  },
  evaluation: { batchId: 'batch', status: 'decided', decisions: [] },
};
const sends = [];
const activityDrafts = [];
let refetchedSource = 0;
if (screen === 'activity') {
  Object.assign(ingestionClient, {
    events: async () => ({ items: [incoming] }),
    deliveryStatus: async () => ({ configured: true, decisionConfigured: true }),
  });
  Object.assign(client, {
    goal: async () => ({ ...activityGoal, goalSessionId: 'goal-thread' }),
    connections: async () => [
      {
        presentation: {
          name: '渠道',
          summary: '',
          description: '',
          abilities: [],
          permissions: [],
          sources: [{ id: 'fixture-source', name: '内置来源', icon: 'inbox' }],
          localization: {
            defaultLocale: 'zh-CN',
            translations: { en: { sourceNames: { 'fixture-source': 'Product source' } } },
          },
        },
      },
    ],
    mainConversation: async () => ({ conversationId: 'main' }),
    goalAttentionDraft: async (id, data) => {
      activityDrafts.push([id, data]);
      return {
        text: 'immutable-body',
        displayText: data.locale === 'en' ? 'English snapshot' : '中文快照',
      };
    },
    send: async (...args) => {
      sends.push(args);
      if (sends.length === 1) throw Error('lost acknowledgement');
    },
  });
}
if (screen === 'trigger')
  client.get = async (id) => {
    refetchedSource += 1;
    return id === 'goal' ? { purpose: 'goal', title: '真实用户标题' } : { purpose: 'main' };
  };
const authorizationCalls = [];
const testConnection = {
  connectionId: 'fixture-connector',
  presentation: { deviceCapability: 'system-notifications' },
};
if (screen === 'auth') {
  client.connectChannel = async (id, choice) => {
    authorizationCalls.push([id, choice]);
    if (choice) return { status: 'connected' };
    return {
      status: 'choose',
      label: '选择项目',
      labels: { en: 'Choose a project' },
      choices: [
        { id: 'unchanged-id', label: '原始项目名' },
        { id: 'other-id', label: '产品回退', labels: { en: 'Product fallback' } },
      ],
    };
  };
}
function AuthorizationFixture() {
  const { selection, begin } = useChannelAuthorization();
  return selection ? (
    <section data-selection-id={selection.id}>
      <h2>{selection.label}</h2>
      {selection.choices.map((choice) => (
        <button key={choice.id} onClick={() => void begin(testConnection, choice.id)}>
          {choice.label}
        </button>
      ))}
    </section>
  ) : (
    <button onClick={() => void begin(testConnection)}>Connect fixture</button>
  );
}
let diagnosticJob;
if (screen === 'diagnostics') {
  client.diagnosticUploadStatus = async () => ({
    available: mode === 'feedback',
    upload: diagnosticJob,
  });
  client.uploadDiagnostics = async () => {
    diagnosticJob = {
      id: 'fixture-feedback-42',
      state: 'failed',
      error: 'unknown_outcome',
      warnings: [],
    };
    return diagnosticJob;
  };
}
let storageHandle;
let failStorage = false;
if (screen === 'storage' || screen === 'diagnostics') {
  window.webkit = {
    messageHandlers: {
      hh: {
        async postMessage({ method }) {
          if (method === 'cleanStorageSpace' || (method === 'storageSpace' && failStorage))
            throw Error('fixture');
          if (method === 'storageInstances') throw Error('storage_not_managed');
          if (method === 'exportDiagnostics') return { filename: 'HH-diagnostics-example.zip' };
          if (method === 'storageSpace')
            return { id: 'snapshot', usage: { logs: 1024 }, cleanable: { logs: 1024 } };
        },
      },
    },
  };
}
function StorageFixture() {
  const [active, setActive] = useState(true);
  const storage = useStorageSpace(active);
  useEffect(() => {
    storageHandle = storage;
  }, [storage]);
  return (
    <>
      <button data-storage-navigation onClick={() => setActive((current) => !current)}>
        Toggle storage
      </button>
      {active && <StorageSpacePanel storage={storage} />}
    </>
  );
}
const scheduleFixture = [
  ['every-day', 86400],
  ['every-hour', 3600],
  ['every-minute', 60],
  ['every-second', 1],
  ['two-hours', 7200],
].map(([scheduleId, seconds]) => ({
  scheduleId,
  instruction: scheduleId,
  state: 'active',
  source: {},
  rule: { kind: 'interval', seconds },
  target: { type: 'main_session' },
  timeZone: 'UTC',
}));
if (screen === 'schedules')
  Object.assign(client, {
    schedules: async () => ({ items: scheduleFixture }),
    backgroundBudget: async () => ({ enabled: false }),
  });
let pluginInstance;
let pluginRequests = 0;
function PluginFixture({ language }) {
  useEffect(() => {
    const stop = new AbortController();
    const context = {
      get locale() {
        return desktopLanguage();
      },
      signal: stop.signal,
      contributionId: 'fixture',
      client: {
        async request(_method, path) {
          pluginRequests += 1;
          if (path === '/watch') return { roots: [] };
          if (path === '/notices') return { status: 'ready' };
          if (path === '/settings') return null;
          if (path === '/fixture') {
            const groups = [
              {
                group: 'im',
                options: [
                  { id: 'fixture-option', enabled: true, label: ['收消息', 'Receive messages'] },
                ],
              },
            ];
            return {
              accounts: [
                { name: '真实账号一', account: 'a', groups },
                { name: '真实账号二', account: 'b', organization: '真实组织', groups },
              ],
            };
          }
          throw Error(path);
        },
      },
    };
    const target = document.querySelector('#plugin-content');
    pluginInstance =
      mode === 'media'
        ? mediaModelForm({
            kind: 'tts',
            zh: ['语音', '生成语音'],
            en: ['Speech', 'Generate speech'],
          })(target, context)
        : mode === 'dingtalk'
          ? mountDingTalk(target, context)
          : mountFeishu(target, context);
    return () => {
      stop.abort();
      pluginInstance?.unmount();
    };
  }, []);
  useEffect(() => {
    pluginInstance?.updateLocale?.();
  }, [language]);
  return <div id="plugin-content" />;
}
function App() {
  const language = useDesktopLanguage();
  return (
    <main data-language={language}>
      <DesktopToastLayer />
      <button
        type="button"
        data-fixture-language
        onClick={() => void saveDesktopLanguage(language === 'en' ? 'zh-CN' : 'en')}
      >
        {language === 'en' ? '简体中文' : 'English'}
      </button>
      {screen === 'auth' ? (
        <AuthorizationFixture />
      ) : screen === 'diagnostics' ? (
        <DiagnosticsDialog onClose={() => {}} />
      ) : screen === 'activity' ? (
        <IngestionPanel goals={[activityGoal]} onOpenMain={() => {}} onOpenProgress={() => {}} />
      ) : screen === 'trigger' ? (
        <>
          <TriggerSource conversationId="main" onOpen={() => {}} />
          <TriggerSource conversationId="goal" onOpen={() => {}} />
          <TaskConfirmationHistory
            receipt={{ taskTitle: '用户任务', decision: 'revise', feedback: '用户反馈 {x} / Ω' }}
          />
          <p data-untitled-reference>{referenceDisplayTitle('')}</p>
          <p data-user-reference>{referenceDisplayTitle('未命名 Codex 会话')}</p>
        </>
      ) : screen === 'storage' ? (
        <StorageFixture />
      ) : screen === 'plugin' ? (
        <PluginFixture language={language} />
      ) : screen === 'schedules' ? (
        <SchedulesPanel />
      ) : screen === 'tasks' ? (
        <ItemsPage
          agentName="hi bot"
          goals={[]}
          scopeKey="fixture"
          onOpenGoal={() => {}}
          goalDetailOpen={false}
          goalDetailError=""
          onCompose={() => {}}
          active
        />
      ) : screen === 'skills' ? (
        <SkillsPanel />
      ) : (
        <HarnessSettingsPanel
          scope={{ tenantId: 'fixture', accountId: 'fixture', agentId: 'fixture' }}
          initiallyExpandCodex={false}
          onConfigureModel={() => {}}
          onModelsChanged={() => {}}
          modelSettingsRevision={0}
          selection={{ currentProfileId: 'pi' }}
          countSlot={null}
        />
      )}
    </main>
  );
}

createRoot(root).render(<App />);

const text = () => document.body.innerText;
const match = (value, expected) => {
  if (!expected.test(value)) throw Error(`Expected ${expected}; observed: ${value}`);
};
async function waitFor(find) {
  for (let tries = 0; tries < 150; tries++) {
    const value = find();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error('UI state did not appear: ' + text());
}
const item = (selector, value) =>
  Array.from(root.querySelectorAll(selector)).find((node) => node.textContent.includes(value));

function assert(condition, message) {
  if (!condition) throw Error(message + ': ' + text());
}

async function changeLanguage(language) {
  (await waitFor(() => root.querySelector('[data-fixture-language]'))).click();
  await waitFor(() => root.querySelector(`[data-language=${language}]`));
}

const taskTitles = () =>
  [...root.querySelectorAll('.task-state-open .item-title')].map((title) => title.textContent);

async function checkTaskFilter(label, id, titles) {
  const before = taskRequests.length;
  item('.items-switch button', label).click();
  await waitFor(
    () => taskRequests.length > before && taskRequests.at(-1).slice(2).join(':') === id + ':open',
  );
  await waitFor(() => taskTitles().join('|') === titles.join('|'));
}

function searchSkills(value) {
  const field = root.querySelector('.skills-search input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

const closeToast = () =>
  document.querySelector(
    'button[data-slot="toast-close-button"], button[data-slot="toast-close"], button[aria-label="Close toast"]',
  );

async function failTask() {
  if (!root.querySelector('dialog[open]'))
    root.querySelector('[aria-label="用户写的任务"]').click();
  const button = await waitFor(() =>
    root.querySelector('dialog[open] .item-actions .primary:not([disabled])'),
  );
  button.click();
}

async function failConfirmation() {
  if (!root.querySelector('dialog[open]')) item('button', 'Approval task').click();
  const button = await waitFor(() =>
    root.querySelector('dialog[open] .task-confirmation .item-actions button:not([disabled])'),
  );
  button.click();
}

async function failInstall() {
  const install = await waitFor(
    () =>
      root.querySelector('dialog[open] .channel-connect:not([disabled])') ??
      root.querySelector('button[aria-label="Connect OpenClaw"]:not([disabled])'),
  );
  match(install.textContent, /Install|安装/);
  install.click();
  await waitFor(() => /Downloading and installing|正在下载安装/.test(text()));
}

async function verifyToast(fail, en, zh) {
  await fail();
  await waitFor(() => en.test(text()));
  const englishClose = await waitFor(closeToast);
  await changeLanguage('zh-CN');
  await waitFor(() => zh.test(text()));
  assert(closeToast() === englishClose, 'An active toast was replaced on locale change');
  closeToast().click();
  await waitFor(() => !zh.test(text()));
  await changeLanguage('en');
  assert(!en.test(text()), 'A dismissed Chinese toast reappeared in English');

  await fail();
  await waitFor(() => en.test(text()));
  closeToast().click();
  await waitFor(() => !en.test(text()));
  await changeLanguage('zh-CN');
  assert(!zh.test(text()), 'A dismissed English toast reappeared in Chinese');

  await fail();
  await waitFor(() => zh.test(text()));
  const oldClose = await waitFor(closeToast);
  await fail();
  await waitFor(() => zh.test(text()) && closeToast() && closeToast() !== oldClose);
  oldClose.click();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert(zh.test(text()) && failedOperations === 4, 'The old dismissal consumed a new event');
}

async function verify() {
  if (screen === 'auth') {
    (await waitFor(() => item('button', 'Connect fixture'))).click();
    await waitFor(() => text().includes('选择项目'));
    await changeLanguage('en');
    match(text(), /Choose a project/);
    match(text(), /Product fallback/);
    match(text(), /原始项目名/);
    assert(authorizationCalls.length === 1, 'Changing language restarted the authorization flow');
    item('button', '原始项目名').click();
    await waitFor(() => authorizationCalls.length === 2);
    assert(authorizationCalls[1][1] === 'unchanged-id', 'Locale changed the project ID');
    return;
  }
  if (screen === 'diagnostics') {
    await waitFor(() => text().includes(mode === 'feedback' ? '上传反馈' : '导出压缩包'));
    await changeLanguage('en');
    const dialog = await waitFor(() => document.querySelector('.diagnostics-drawer'));
    const button = (name) =>
      [...dialog.querySelectorAll('button')].find(
        (node) => !node.disabled && node.textContent.includes(name),
      );
    if (mode === 'feedback') {
      (await waitFor(() => button('Upload feedback'))).click();
      await waitFor(() => text().includes('Feedback ID: fixture-feedback-42'));
      match(text(), /Couldn’t confirm the upload\. Reopen this panel/);
      return;
    }
    (await waitFor(() => button('Export archive'))).click();
    await waitFor(() => text().includes('Exported: HH-diagnostics-example.zip'));
    await changeLanguage('zh-CN');
    match(text(), /HH-diagnostics-example.zip/);
    assert(!text().includes('Exported:'), 'Export receipt did not follow the locale');
    return;
  }
  if (screen === 'trigger') {
    await waitFor(() => text().includes('来自主聊'));
    await changeLanguage('en');
    match(text(), /From Main Chat/);
    match(text(), /From Goal “真实用户标题”/);
    match(text(), /Task “用户任务” · Changes requested\s+用户反馈 \{x\} \/ Ω/u);
    match(root.querySelector('[data-untitled-reference]').textContent, /^Untitled /);
    assert(
      root.querySelector('[data-user-reference]').textContent === '未命名 Codex 会话',
      'A real reference title was rewritten',
    );
    await changeLanguage('zh-CN');
    match(text(), /来自主聊/);
    match(text(), /任务「用户任务」：反馈并调整\s+用户反馈/u);
    assert(refetchedSource === 2, 'Changing language should not refetch TriggerSource');
    return;
  }
  if (screen === 'activity') {
    await waitFor(() => text().includes('内置来源'));
    await changeLanguage('en');
    match(text(), /Product source/);
    match(text(), /外部内容/);
    (await waitFor(() => root.querySelector('.event-menu-trigger'))).click();
    (
      await waitFor(() =>
        [...document.querySelectorAll('[role=menuitem]')].find((node) =>
          node.textContent.includes('Follow this'),
        ),
      )
    ).click();
    const drawer = await waitFor(() => document.querySelector('.event-attention-drawer'));
    const select = await waitFor(() => drawer.querySelector('select'));
    select.value = 'goal';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    (await waitFor(() => drawer.querySelector('button[type=submit]:not([disabled])'))).click();
    await waitFor(() => text().includes('Retry sending'));
    assert(
      activityDrafts[0][1].locale === 'en' && sends[0][3] === 'English snapshot',
      'First send did not use the active language',
    );
    await changeLanguage('zh-CN');
    match(text(), /内置来源/);
    match(text(), /重试发送/);
    drawer.querySelector('button[type=submit]').click();
    await waitFor(() => sends.length === 2);
    assert(
      activityDrafts.length === 1 && JSON.stringify(sends[0]) === JSON.stringify(sends[1]),
      'Language changed the in-flight request or client message ID',
    );
    return;
  }
  if (screen === 'schedules') {
    await waitFor(() => text().includes('every-hour'));
    await changeLanguage('en');
    for (const expected of [
      'Every day',
      'Every hour',
      'Every minute',
      'Every second',
      'Every 2 hours',
    ])
      assert(text().includes(expected), 'Missing ' + expected);
    assert(!/Every 1 (days|hours|minutes|seconds)/.test(text()), 'Incorrect singular interval');
    await changeLanguage('zh-CN');
    assert(!text().includes('Every hour'), 'Schedule remained in English');
    return;
  }
  if (screen === 'plugin') {
    await changeLanguage('en');
    const host = document.querySelector('#plugin-content');
    if (mode === 'dingtalk') {
      const trigger = await waitFor(() => host.querySelector('.dingtalk-account-trigger'));
      trigger.click();
      const menu = host.querySelector('.dingtalk-account-menu');
      const input = host.querySelector('input[type=checkbox]');
      assert(!menu.hidden && input.checked, 'Fixture account picker did not open');
      match(trigger.textContent, /真实账号一 · Organization name unavailable/);
      await changeLanguage('zh-CN');
      match(trigger.textContent, /真实账号一 · 组织名称未知/);
      match(menu.textContent, /真实账号二 · 真实组织/);
      assert(
        !menu.hidden && host.querySelector('input[type=checkbox]') === input && input.checked,
        'Locale reset the DingTalk account picker',
      );
      await changeLanguage('en');
      assert(
        trigger.getAttribute('aria-expanded') === 'true' && pluginRequests === 1,
        'Locale reloaded the DingTalk account picker',
      );
    } else if (mode === 'media') {
      const button = await waitFor(() => host.querySelector('button:not([disabled])'));
      button.click();
      const dialog = await waitFor(() => document.querySelector('dialog[open]'));
      const key = dialog.querySelector('input[name=key]');
      key.value = 'fixture-unsaved';
      const provider = dialog.querySelector('select[name=provider]');
      const selection = provider.value;
      await changeLanguage('zh-CN');
      match(dialog.textContent, /生成语音|语音/);
      assert(
        dialog.open && key.value === 'fixture-unsaved' && provider.value === selection,
        'Locale reset the open media form',
      );
      await changeLanguage('en');
      assert(
        dialog.open &&
          dialog.querySelector('h2').textContent === 'Speech' &&
          key.value === 'fixture-unsaved',
        'Media dialog did not switch back in place',
      );
      assert(pluginRequests === 1, 'Locale reloaded media settings');
    } else {
      const shadow = await waitFor(() => host.shadowRoot);
      const add = shadow.querySelector('button.add');
      add.click();
      const input = shadow.querySelector('input[type=url]');
      const nested = shadow.querySelector('input[type=checkbox]');
      input.value = 'https://fixture.feishu.cn/wiki/example';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      nested.checked = true;
      await changeLanguage('zh-CN');
      match(input.placeholder, /粘贴/);
      assert(
        input.value.endsWith('/example') && nested.checked && !input.form.hidden,
        'Locale reset the open Feishu form',
      );
      await changeLanguage('en');
      match(input.placeholder, /Paste a Docx/);
      assert(
        !input.form.hidden && nested.checked && pluginRequests === 2,
        'Locale reloaded the Feishu view',
      );
    }
    return;
  }
  if (screen === 'storage') {
    await waitFor(() => storageHandle?.previewValid);
    await changeLanguage('en');
    failStorage = true;
    storageHandle.clean('logs');
    await waitFor(() => text().includes('Couldn’t read storage usage.'));
    match(text(), /again\. Couldn’t read storage usage/);
    const { error: old, dismissError } = storageHandle;
    const dismissOld = () => dismissError(old);
    await changeLanguage('zh-CN');
    await waitFor(() => text().includes('未能确认清理结果'));
    closeToast().click();
    await waitFor(() => !storageHandle.error);
    await changeLanguage('en');
    assert(
      !text().includes('Couldn’t confirm the cleanup'),
      'A dismissed storage error reappeared',
    );
    storageHandle.refresh();
    await waitFor(() => storageHandle.error);
    dismissOld();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert(
      storageHandle.error && text().includes('Couldn’t read storage usage.'),
      'Old dismissal cleared a new storage event',
    );
    const navigate = root.querySelector('[data-storage-navigation]');
    navigate.click();
    await waitFor(() => !storageHandle.active && !storageHandle.error);
    navigate.click();
    await waitFor(() => storageHandle.active);
    assert(!text().includes('Couldn’t read storage usage.'), 'Leaving Storage kept an old toast');
    return;
  }
  await waitFor(() =>
    screen === 'tasks'
      ? item('button', mode === 'empty' ? '需我处理' : '用户写的任务')
      : screen === 'skills'
        ? text().includes('用户自定义技能说明')
        : item('button,span', '当前 Runtime'),
  );
  await changeLanguage('en');
  if (screen === 'tasks') {
    match(
      text(),
      /Needs my attention[\s\S]*Assigned to me[\s\S]*Assigned to the assistant[\s\S]*All[\s\S]*To do/,
    );
    if (mode === 'toast') {
      await verifyToast(
        failTask,
        /Couldn’t confirm task updates \(1\)/,
        /有 1 项任务未确认更新结果/,
      );
      return;
    }
    if (mode === 'confirmation') {
      await verifyToast(failConfirmation, /Couldn’t confirm submission/, /未确认提交结果/);
      assert(
        item('dialog[open] button', '重试同一答复'),
        'Dismissing a toast changed the retry action',
      );
      assert(
        confirmationRequests.length === 4 &&
          confirmationRequests.every(
            ([id, reply]) =>
              id === '2' &&
              reply.confirmationId === confirmationId &&
              reply.expectedRevision === 1 &&
              reply.decision === 'approve' &&
              reply.feedback === '',
          ),
        'Dismissing a toast or changing language changed the confirmation reply',
      );
      return;
    }
    if (mode === 'empty') match(text(), /No tasks yet/);
    else {
      match(text(), /In progress/);
      match(text(), /Awaiting confirmation/);
      assert(
        taskTitles().join('|') === 'Approval task|用户写的任务|In-flight task',
        'Unexpected default task order',
      );
      assert(
        taskRequests.some((request) => request.slice(2).join(':') === 'needs_me:open'),
        'Missing needs_me request',
      );
      root.querySelector('[aria-label="用户写的任务"]').click();
      const details = await waitFor(() => root.querySelector('dialog'));
      match(details.innerText, /Status[\s\S]*To do[\s\S]*Assigned to me[\s\S]*用户写的描述/);
      details.dispatchEvent(new Event('cancel', { cancelable: true }));
      await checkTaskFilter('Assigned to me', 'human', ['用户写的任务', 'In-flight task']);
      await checkTaskFilter('Assigned to the assistant', 'agent', ['Approval task', 'Agent task']);
      await checkTaskFilter('All', 'all', [
        'Approval task',
        '用户写的任务',
        'In-flight task',
        'Agent task',
      ]);
      for (const [group, label] of [
        ['done', 'Completed'],
        ['closed', 'Closed'],
      ]) {
        const summary = root.querySelector(`.task-state-${group} summary`);
        assert(summary.textContent.trim().startsWith(label), 'Unexpected task group label');
        summary.click();
        await waitFor(() =>
          taskRequests.some((request) => request.slice(2).join(':') === 'all:' + group),
        );
      }
      await waitFor(() => text().includes('Completed task') && text().includes('Closed task'));
      const before = taskTitles().join('|');
      const reads = taskRequests.length;
      await changeLanguage('zh-CN');
      assert(
        !taskRequests.slice(reads).some((request) => request[2] !== 'all'),
        'Locale changed the requested task filter',
      );
      assert(
        root.querySelector('.items-switch button[data-selected=true]')?.textContent.trim() ===
          '全部',
        'Locale changed selection',
      );
      assert(taskTitles().join('|') === before, 'Locale changed the task order or membership');
      return;
    }
  } else if (screen === 'skills') {
    if (mode === 'error') {
      const picker = root.querySelector('.skills-page input[type=file]');
      function choose(name) {
        const transfer = new DataTransfer();
        transfer.items.add(new File(['---\nname: fixture\n---'], name));
        picker.files = transfer.files;
        picker.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const en = /Couldn’t confirm installation/;
      const zh = /未能确认安装结果/;

      choose('SKILL.md');
      await waitFor(() => rejectSkillInstall);
      await changeLanguage('zh-CN');
      rejectSkillInstall(Error('unavailable'));
      await waitFor(() => zh.test(text()));
      const close = await waitFor(closeToast);
      await changeLanguage('en');
      await waitFor(() => en.test(text()) && !zh.test(text()));
      assert(closeToast() === close, 'Locale changed the active Skills error');
      close.click();
      await waitFor(() => !en.test(text()));
      await changeLanguage('zh-CN');
      assert(!zh.test(text()), 'Locale revived a dismissed Skills error');

      choose('名称.md');
      await waitFor(() => /文件名只能用.*名称.md/.test(text()));
      await changeLanguage('en');
      await waitFor(() => /file and folder names: 名称\.md/i.test(text()));
      return;
    }
    match(text(), /用户自定义技能说明/);
    match(text(), /第三方技能说明/);
    searchSkills('第三方技能说明');
    await waitFor(
      () => text().includes('imported-skill') && !text().includes('用户自定义技能说明'),
    );
    searchSkills('');
    await waitFor(() => text().includes('用户自定义技能说明'));
    item('[role=tab]', 'Official').click();
    await waitFor(() => root.querySelector('.skill-row')?.textContent.includes('hh-goal'));
    if (mode !== 'search')
      match(
        root.querySelector('.skill-description').textContent,
        /^Queries and one-off collaboration do not require creating a goal\. Create, advance, update, and report on goals\./,
      );
    async function findGoalSkill() {
      searchSkills('no-such-skill-description');
      await waitFor(() => !root.querySelector('.skill-row'));
      searchSkills('临时协作');
      await waitFor(() => root.querySelector('.skill-row')?.textContent.includes('hh-goal'));
    }
    await findGoalSkill();
    await changeLanguage('zh-CN');
    await findGoalSkill();
    if (mode !== 'search') match(text(), /查询和临时协作不要求创建目标/);
    return;
  } else {
    for (const [kind, expected] of [
      ['Pi', /Select a model/],
      ['Claude Code', /Uses your configured Claude Code/],
      ['OpenClaw', /OpenClaw CLI/],
      ['OpenCode', /OpenCode CLI/],
    ]) {
      const row = item('.settings-list-row', kind);
      assert(row, 'Missing Runtime ' + kind);
      match(row.textContent, expected);
    }
    match(text(), /Current runtime/);
    if (/\p{Script=Han}/u.test(text().replace('简体中文', ''))) throw Error(text());
    await verifyToast(failInstall, /Installation did not finish/, /安装未完成，请重试/);
    return;
  }
  await changeLanguage('zh-CN');
  match(text(), /需我处理/);
}

if (new URLSearchParams(location.search).has('verify')) {
  verify().then(
    () => (document.body.dataset.verification = 'passed'),
    (error) => {
      document.body.dataset.verification = 'failed';
      document.querySelector('#result').textContent = error.message;
    },
  );
}
