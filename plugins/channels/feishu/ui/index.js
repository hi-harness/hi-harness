import { button, element, showFeedback } from './dom.js';
import { mountPermissions } from './permissions.js';
import { mountMessagePriority } from './message-priority.js';

const messages = {
  title: ['已关注', 'Following'],
  add: ['添加关注', 'Follow a document'],
  follow: ['关注', 'Follow'],
  cancel: ['取消', 'Cancel'],
  url: ['粘贴 Docx、Wiki 或文件夹链接', 'Paste a Docx, Wiki or folder link'],
  descendants: ['包含子文档', 'Include nested documents'],
  empty: ['还没有关注文档', 'No documents followed yet'],
  remove: ['取消关注', 'Unfollow'],
  docx: ['云文档', 'Document'],
  wiki: ['知识库节点', 'Wiki page'],
  folder: ['文件夹', 'Folder'],
  restricted: ['部分内容无权访问', 'Some items are inaccessible'],
  denied: ['无法访问的文档', 'Inaccessible documents'],
  invalid: [
    '请粘贴有效的飞书 Docx、Wiki 或文件夹链接。',
    'Enter a valid Feishu Docx, Wiki or folder link.',
  ],
  readError: ['未能读取关注列表，请重试。', 'Could not load followed documents. Try again.'],
  saveError: ['未能确认更改，请刷新后核对。', 'Could not confirm the change. Refresh to check.'],
  reload: ['刷新', 'Refresh'],
  notices: ['评论通知', 'Comment notifications'],
  checking: ['检查中', 'Checking'],
  ready: ['已启用', 'Enabled'],
  blocked: ['待配置', 'Setup needed'],
  unavailable: ['暂不可用', 'Unavailable'],
  readyDetail: [
    '接收飞书发给你的评论和回复。',
    'Receive comments and replies addressed to you in Feishu.',
  ],
  setupDetail: [
    '仅需订阅用户身份的文档评论事件。快捷配置可能同时勾选机器人事件和卡片回调，请先核对。',
    'Only the user comment event is needed. Check the quick setup for additional bot events or card callbacks.',
  ],
  authDetail: [
    '请检查应用权限和账号授权。',
    'Check the app permissions and account authorization.',
  ],
  setup: ['配置评论通知', 'Configure notifications'],
  manual: ['手动配置', 'Manual setup'],
  manage: ['管理飞书授权', 'Manage Feishu authorization'],
};

function external(url, text) {
  const link = element('a', '', text);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}
export function mount(host, context) {
  const root = host.attachShadow({ mode: 'open' });
  const t = (key) => messages[key][context.locale?.startsWith('en') ? 1 : 0];
  const request = (path, body = {}) =>
    context.client.request('POST', path, { ...body, connectionId: context.connectionId });
  const style = element('link', '');
  style.rel = 'stylesheet';
  style.href = new URL('./watch.css', import.meta.url).href;
  root.append(style);
  if (context.contributionId === 'tool-permissions')
    return mountPermissions(root, context, request);
  if (context.contributionId === 'message-priority')
    return mountMessagePriority(root, context, request);
  const watch = element('section', 'watch');
  const head = element('header', '');
  const form = element('form', '');
  form.hidden = true;
  const input = element('input', 'url');
  input.type = 'url';
  input.required = true;
  input.placeholder = t('url');
  input.setAttribute('aria-label', t('url'));
  const nested = element('label', 'nested');
  nested.hidden = true;
  const checkbox = element('input', '');
  checkbox.type = 'checkbox';
  const nestedCaption = document.createTextNode(t('descendants'));
  nested.append(checkbox, nestedCaption);
  input.oninput = () => {
    const path = URL.canParse(input.value) ? new URL(input.value).pathname : '';
    nested.hidden = !/^\/(wiki|drive\/folder)\//.test(path);
    if (nested.hidden) checkbox.checked = false;
  };
  const add = button(t('add'), 'text-action add', () => {
    form.hidden = false;
    add.hidden = true;
    input.focus();
  });
  function closeForm() {
    form.reset();
    form.hidden = true;
    nested.hidden = true;
    add.hidden = false;
    add.disabled = false;
    add.focus();
  }
  const heading = element('h3', '', t('title'));
  head.append(heading, add);
  const submit = element('button', 'primary', t('follow'));
  submit.type = 'submit';
  const actions = element('div', 'actions');
  const cancel = button(t('cancel'), 'text-action', closeForm);
  actions.append(cancel, submit);
  form.append(input, nested, actions);
  const list = element('ul', 'items');
  const status = element('p', 'feedback');
  status.setAttribute('role', 'status');
  const retry = button(t('reload'), 'text-action', () => void update('/watch'));
  retry.hidden = true;
  watch.append(head, form, list, status, retry);

  let watchResult;
  let refreshRows = [];
  function renderRows() {
    const result = watchResult;
    list.replaceChildren();
    refreshRows = [];
    for (const item of result.roots) {
      const row = element('li', '');
      const title = external(item.url, '');
      title.title = item.url;
      const info = element('div', 'item-copy');
      const captionNode = element('small', '', '');
      info.append(title, captionNode);
      const remove = button('×', 'remove', () => void update('/watch/remove', { id: item.id }));
      const refresh = () => {
        const name = item.title || t(item.kind) + ' / ' + item.token.slice(-8);
        const caption = [item.title ? t(item.kind) : new URL(item.url).hostname];
        if (item.descendants) caption.push(t('descendants'));
        if (result.restricted?.includes(item.id)) caption.push(t('restricted'));
        title.textContent = name;
        captionNode.textContent = caption.join(' / ');
        remove.title = t('remove');
        remove.setAttribute('aria-label', t('remove') + ' ' + name);
      };
      refreshRows.push(refresh);
      refresh();
      row.append(info, remove);
      list.append(row);
    }
  }

  async function update(path, params) {
    const controls = [...watch.querySelectorAll('input,button')];
    controls.forEach((control) => {
      control.disabled = true;
    });
    try {
      const result = await request(path, params);
      if (context.signal.aborted) return;
      watchResult = result;
      renderRows();
      if (result.inaccessibleDocuments?.length) {
        showFeedback(
          context,
          status,
          () => t('denied') + ' (' + result.inaccessibleDocuments.length + ')',
          'danger',
        );
      } else status.textContent = result.roots.length ? '' : t('empty');
      retry.hidden = true;
      if (path === '/watch/add') closeForm();
    } catch {
      if (context.signal.aborted) return;
      showFeedback(
        context,
        status,
        () => t(path === '/watch' ? 'readError' : 'saveError'),
        'danger',
      );
      retry.hidden = false;
    } finally {
      controls.forEach((control) => {
        control.disabled = false;
      });
    }
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    const url = URL.canParse(input.value) ? new URL(input.value) : undefined;
    if (
      !url ||
      url.protocol !== 'https:' ||
      !/(^|\.)feishu\.cn$/.test(url.hostname) ||
      !/^\/(docx|wiki|drive\/folder)\/[a-zA-Z0-9]+\/?$/.test(url.pathname) ||
      url.username ||
      url.password ||
      url.port
    ) {
      showFeedback(context, status, () => t('invalid'), 'danger');
      input.focus();
      return;
    }
    void update('/watch/add', { url: input.value, descendants: checkbox.checked });
  };
  const notice = element('section', 'notice');
  const noticeHead = element('header', '');
  const badge = element('span', 'badge', t('checking'));
  badge.setAttribute('role', 'status');
  const noticeTitle = element('h3', '', t('notices'));
  noticeHead.append(noticeTitle, badge);
  const description = element('p', 'description');
  const links = element('div', 'links');
  const refresh = button(t('reload'), 'text-action', refreshNotices);
  const manage = external(
    'https://accounts.feishu.cn/accounts/security/page/apply_authorization',
    t('manage'),
  );
  notice.append(noticeHead, description, links);
  root.append(watch, notice);
  let timer;
  let notices;
  let setupLink;
  let manualLink;
  function renderNoticeCopy() {
    const state = notices?.status ?? 'checking';
    badge.textContent = t(state);
    description.textContent =
      state === 'ready'
        ? t('readyDetail')
        : state === 'blocked'
          ? t(notices.consoleUrl ? 'setupDetail' : 'authDetail')
          : '';
    if (setupLink) setupLink.textContent = t('setup');
    if (manualLink) manualLink.textContent = t('manual');
    manage.textContent = t('manage');
    refresh.textContent = t('reload');
  }
  async function refreshNotices() {
    clearTimeout(timer);
    refresh.disabled = true;
    let data;
    try {
      data = await request('/notices');
    } catch {
      data = { status: 'unavailable' };
    }
    if (context.signal.aborted) return;
    const state = data.status;
    badge.dataset.state = state;
    notices = data;
    setupLink =
      state === 'blocked' && data.configurationUrl
        ? external(data.configurationUrl, t('setup'))
        : undefined;
    manualLink =
      state === 'blocked' && data.consoleUrl ? external(data.consoleUrl, t('manual')) : undefined;
    links.replaceChildren(...[setupLink, manualLink, manage, refresh].filter(Boolean));
    renderNoticeCopy();
    refresh.disabled = false;
    if (state === 'checking') timer = setTimeout(refreshNotices, 2000);
  }
  void update('/watch');
  void refreshNotices();
  return {
    updateLocale() {
      heading.textContent = t('title');
      noticeTitle.textContent = t('notices');
      input.placeholder = t('url');
      input.setAttribute('aria-label', t('url'));
      nestedCaption.data = t('descendants');
      add.textContent = t('add');
      cancel.textContent = t('cancel');
      submit.textContent = t('follow');
      retry.textContent = t('reload');
      if (
        watchResult &&
        !watchResult.roots.length &&
        retry.hidden &&
        !watchResult.inaccessibleDocuments?.length
      ) {
        status.textContent = t('empty');
      }
      for (const refreshRow of refreshRows) refreshRow();
      renderNoticeCopy();
    },
    unmount() {
      clearTimeout(timer);
      root.replaceChildren();
    },
  };
}
