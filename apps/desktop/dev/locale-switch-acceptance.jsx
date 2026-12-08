import { createRoot } from 'react-dom/client';
import { client, runtimeConnection } from '../src/renderer/host/chat-client.js';
import { saveDesktopLanguage, useDesktopLanguage } from '../src/renderer/i18n/locale.js';
import { DesktopToastLayer } from '../src/renderer/ui/result-toast.js';
import { ItemsPage } from '../src/renderer/pages/goals/items-page.js';
import { SkillsPanel } from '../src/renderer/pages/skills/skills.js';
import { HarnessSettingsPanel } from '../src/renderer/pages/harnesses/harness-settings.js';
import { accountsPanel } from '../../../plugins/channels/dingtalk/ui/accounts.js';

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
const dingTalkRequests = [];
const dingTalkConnection = [];
function mountDingTalkFixture(element) {
  const stop = new AbortController();
  const future = Date.now() + 60_000;
  let accounts = [
    { id: 'active', accountName: '测试账号一', authorizationExpiresAt: future },
    { id: 'expired', accountName: '测试账号二', authorizationExpiresAt: future - 120_000 },
  ];
  const panel = accountsPanel(element, {
    locale: 'en',
    signal: stop.signal,
    client: {
      async request(method, path, input) {
        if (method !== 'POST' || path !== '/accounts') throw Error('Unexpected account route');
        dingTalkRequests.push(input);
        if (input.action === 'refresh')
          accounts = accounts.map((account) =>
            account.id === input.profile ? { ...account, authorizationExpiresAt: future } : account,
          );
        if (input.action === 'logout')
          accounts = accounts.filter((account) => account.id !== input.profile);
        return { accounts, authenticated: input.action !== 'logout', cliName: 'fixture' };
      },
    },
    setConnectionActive: async (active) => dingTalkConnection.push(active),
  });
  return () => {
    stop.abort();
    panel.unmount();
  };
}

Object.assign(client, {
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
      {screen === 'tasks' ? (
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
      ) : screen === 'dingtalk' ? (
        <div data-dingtalk-accounts ref={mountDingTalkFixture} />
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
  root.querySelector('[data-fixture-language]').click();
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

async function verifyDingTalk() {
  const panel = await waitFor(() => root.querySelector('[data-dingtalk-accounts]'));
  const row = (name) =>
    [...panel.querySelectorAll('.channel-account-profile')].find((entry) =>
      entry.textContent.includes(name),
    );
  const click = async (name, label) =>
    (
      await waitFor(() =>
        [...(row(name)?.querySelectorAll('button') ?? [])].find(
          (button) => button.textContent === label || button.getAttribute('aria-label') === label,
        ),
      )
    ).click();
  await click('测试账号一', 'Refresh authorization status');
  await waitFor(() => dingTalkRequests.filter(({ action }) => action === 'status').length >= 2);
  assert(
    !dingTalkRequests.some(({ action }) => action === 'refresh'),
    'Status refresh started authorization',
  );
  await click('测试账号二', 'Reauthorize');
  await waitFor(() =>
    dingTalkRequests.some(({ action, profile }) => action === 'refresh' && profile === 'expired'),
  );
  await click('测试账号一', 'Sign out');
  assert(
    !dingTalkRequests.some(({ action }) => action === 'logout'),
    'Logout skipped confirmation',
  );
  await click('测试账号一', 'Yes, sign out');
  await waitFor(() => !row('测试账号一') && row('测试账号二'));
  assert(
    dingTalkRequests.some(({ action, profile }) => action === 'logout' && profile === 'active'),
    'Sign out did not target the selected profile',
  );
  assert(
    dingTalkConnection.includes(false) && row('测试账号二'),
    'Sign out affected another profile',
  );
}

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
  await waitFor(() =>
    screen === 'dingtalk'
      ? root.querySelector('[data-dingtalk-accounts]')
      : screen === 'tasks'
        ? item('button', mode === 'empty' ? '需我处理' : '用户写的任务')
        : screen === 'skills'
          ? text().includes('用户自定义技能说明')
          : item('button,span', '当前 Runtime'),
  );
  await changeLanguage('en');
  if (screen === 'dingtalk') return verifyDingTalk();
  if (screen === 'tasks') {
    match(
      text(),
      /Needs my attention[\s\S]*Assigned to me[\s\S]*Assigned to hi harness[\s\S]*All[\s\S]*To do/,
    );
    if (mode === 'toast') {
      await verifyToast(
        failTask,
        /Updates to 1 tasks are unconfirmed/,
        /有 1 项任务未确认更新结果/,
      );
      return;
    }
    if (mode === 'confirmation') {
      await verifyToast(failConfirmation, /Submission is unconfirmed/, /未确认提交结果/);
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
      await checkTaskFilter('Assigned to hi harness', 'agent', ['Approval task', 'Agent task']);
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
        /^Create, advance, update, and report on goals\.[\s\S]*Questions and one-off collaboration don’t require a goal\.$/,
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
