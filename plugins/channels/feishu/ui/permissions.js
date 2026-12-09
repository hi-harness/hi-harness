import { button, element } from './dom.js';

const labels = {
  docSearch: ['搜索文档', 'Search documents'],
  chatSend: ['以我的身份发消息', 'Send messages as me'],
  mailRead: ['读取邮件并同步新邮件', 'Read mail and sync new arrivals'],
  mailSend: ['以我的身份发邮件', 'Send email as me'],
  hint: [
    '当前助手可以查看会话、消息和文档。以下权限仅对本助手生效。关闭开关会停止使用该功能，账号授权仍保留。',
    'This assistant can read chats, messages and documents. These switches apply to this assistant only. Turning one off keeps your account authorization.',
  ],
  verify: ['前往飞书授权', 'Authorize in Feishu'],
  copy: ['复制授权链接', 'Copy authorization link'],
  copied: ['已复制，在浏览器中打开链接。', 'Copied. Open the link in your browser.'],
  mailboxMissing: [
    '当前账号没有可用的飞书邮箱，请联系企业管理员开通。',
    'This account has no Feishu mailbox. Ask your administrator to enable Feishu Mail.',
  ],
  denied: [
    '未获得所需权限，请在飞书中检查应用权限。',
    'Permission was not granted. Check your Feishu app permissions.',
  ],
  retry: ['重新加载', 'Reload'],
  error: ['无法确认权限状态，请重新加载。', 'Could not verify permissions. Reload to check.'],
  loading: ['正在读取权限…', 'Checking permissions…'],
};

export function mountPermissions(root, context, request) {
  const t = (key) => labels[key][context.locale?.startsWith('en') ? 1 : 0];
  const status = element('p', 'feedback', t('loading'));
  status.setAttribute('role', 'status');
  const retry = button(t('retry'), 'text-action', () => update());
  retry.hidden = true;
  const rows = new Map();
  let enabled = [];
  const hint = element('p', 'description', t('hint'));
  root.append(hint);
  for (const feature of ['docSearch', 'chatSend', 'mailRead', 'mailSend']) {
    const row = element('header');
    // Keep the desktop switch in the light DOM so it inherits the shared control styles.
    const slot = element('slot');
    slot.name = feature;
    const control = element('span');
    control.slot = feature;
    const input = element('input');
    input.type = 'checkbox';
    input.disabled = true;
    input.setAttribute('aria-label', t(feature));
    input.onchange = () => update({ feature, enabled: input.checked });
    control.append(input);
    root.host.append(control);
    const caption = element('span', '', t(feature));
    row.append(caption, slot);
    rows.set(feature, { caption, input, view: context.mountSwitch?.(input, t(feature)) });
    root.append(row);
  }
  const link = element('a', 'text-action', t('verify'));
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const actions = element('div', 'links');
  const copy = button(t('copy'), 'text-action', async () => {
    try {
      await navigator.clipboard.writeText(link.href);
      inlineStatus = 'copied';
      status.textContent = t('copied');
    } catch {
      inlineStatus = undefined;
      status.textContent = link.href;
    }
  });
  actions.append(link, copy);
  actions.hidden = true;
  root.append(actions, status, retry);
  let timer;
  let inlineStatus = 'loading';
  function error(key) {
    if (context.showFeedback) context.showFeedback(status, () => t(key), 'danger', true);
    else {
      inlineStatus = key;
      status.textContent = t(key);
    }
  }
  function render(disabled) {
    for (const [feature, { input, view }] of rows) {
      input.checked = enabled.includes(feature);
      input.disabled = disabled;
      view?.update();
    }
  }
  async function update(change) {
    retry.hidden = true;
    render(true);
    try {
      const data = await request(change ? '/permissions/set' : '/permissions', change);
      if (context.signal.aborted) return;
      inlineStatus = undefined;
      status.textContent = '';
      enabled = data.enabled;
      render(!!data.authorizationUrl);
      actions.hidden = !data.authorizationUrl;
      if (data.authorizationUrl) {
        link.href = data.authorizationUrl;
        timer = setTimeout(() => update(), 2000);
      }
      if (data.failed) error('denied');
      else if (data.mailboxMissing) {
        inlineStatus = 'mailboxMissing';
        status.textContent = t(inlineStatus);
      }
    } catch {
      if (context.signal.aborted) return;
      inlineStatus = undefined;
      status.textContent = '';
      retry.hidden = false;
      error('error');
    }
  }
  void update();
  return {
    updateLocale() {
      hint.textContent = t('hint');
      retry.textContent = t('retry');
      link.textContent = t('verify');
      copy.textContent = t('copy');
      if (inlineStatus) status.textContent = t(inlineStatus);
      for (const [feature, { input, caption, view }] of rows) {
        caption.textContent = t(feature);
        input.setAttribute('aria-label', t(feature));
        view?.update();
      }
    },
    unmount() {
      clearTimeout(timer);
      for (const { view } of rows.values()) view?.unmount();
      root.host.replaceChildren();
      root.replaceChildren();
    },
  };
}
