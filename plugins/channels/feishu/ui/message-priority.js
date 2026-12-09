import { button, element, showFeedback } from './dom.js';

const messages = {
  attention: ['特别关注', 'Priority'],
  muted: ['不关注', 'Muted'],
  standard: [
    '普通消息按会话攒 15 秒，合并处理。',
    'Ordinary messages from each chat are grouped for 15 seconds.',
  ],
  attentionHelp: [
    '采集到后立即处理，并带上同一会话正在等待的消息。',
    'Process these as soon as they are collected, along with pending messages from the same chat.',
  ],
  mutedHelp: [
    '跳过这些消息。设为特别关注的 @ 提醒仍会收到。',
    'Skip these messages. Priority mentions still come through.',
  ],
  add: ['添加', 'Add'],
  remove: ['移除', 'Remove'],
  cancel: ['取消', 'Cancel'],
  search: ['搜索已同步的联系人、群聊或 @ 提醒', 'Search synced people, group chats or mentions'],
  empty: ['暂无', 'None'],
  noMatches: ['没有匹配项', 'No matches'],
  refine: ['输入名称或 ID 缩小范围', 'Type a name or ID to narrow the list'],
  move: ['移至', 'Move to'],
  person: ['联系人', 'Person'],
  chat: ['群聊', 'Group chat'],
  rule: ['消息类型', 'Message type'],
  'mention-me': ['@我', '@me'],
  'mention-all': ['@全体', '@everyone'],
  retry: ['重新加载', 'Reload'],
  loading: ['读取中…', 'Loading…'],
  loadError: ['未能读取消息关注，请重试。', 'Could not load message preferences. Try again.'],
  saveError: ['未能确认更改，请重新加载后核对。', 'Could not confirm the change. Reload to check.'],
};
export function mountMessagePriority(root, context, request) {
  const t = (key) => messages[key][context.locale?.startsWith('en') ? 1 : 0];
  const label = (item) => (item.type === 'rule' ? t(item.id) : item.label);
  const same = (a, b) => a.type === b.type && a.id === b.id;
  const page = element('div', 'preferences');
  const feedback = element('p', 'feedback', t('loading'));
  feedback.setAttribute('role', 'status');
  const reload = button(t('retry'), 'text-action', load);
  reload.hidden = true;
  root.append(page, feedback, reload);
  let policy;
  let picker;
  let refreshPage = [];
  let loading = true;
  function bind(refresh, list = refreshPage) {
    list.push(refresh);
    refresh();
  }
  async function load() {
    reload.hidden = true;
    loading = true;
    refreshPage = [];
    page.replaceChildren();
    feedback.textContent = t('loading');
    try {
      policy = await request('/message-priority');
      if (context.signal.aborted) return;
      feedback.textContent = '';
      draw();
    } catch {
      if (context.signal.aborted) return;
      showFeedback(context, feedback, () => t('loadError'), 'danger');
      reload.hidden = false;
    } finally {
      loading = false;
    }
  }
  function draw(focusList) {
    picker = undefined;
    refreshPage = [];
    const description = element('p', 'description');
    bind(() => {
      description.textContent = t('standard');
    });
    page.replaceChildren(description);
    for (const list of ['attention', 'muted']) {
      const section = element('section', '');
      const head = element('header', '');
      const add = button(t('add'), 'text-action add', () => openPicker(list, section, add));
      const heading = element('h3');
      const description = element('p', 'description');
      bind(() => {
        add.textContent = t('add');
        add.setAttribute('aria-label', t('add') + ' · ' + t(list));
        heading.textContent = t(list);
        description.textContent = t(list + 'Help');
      });
      head.append(heading, add);
      section.append(head, description);
      const chips = element('div', 'chips');
      for (const item of policy[list]) {
        const chip = element('span', 'chip');
        const name = element('span', 'chip-label', label(item));
        name.title = item.type === 'rule' ? name.textContent : item.id;
        const remove = button('×', 'remove', () => change(null, item, list));
        bind(() => {
          name.textContent = label(item);
          name.title = item.type === 'rule' ? name.textContent : item.id;
          remove.setAttribute('aria-label', t('remove') + ' ' + label(item));
        });
        chip.append(name, remove);
        chips.append(chip);
      }
      if (!chips.childElementCount) {
        const empty = element('small');
        bind(() => {
          empty.textContent = t('empty');
        });
        chips.append(empty);
      }
      section.append(chips);
      page.append(section);
      if (focusList === list) add.focus();
    }
  }
  async function change(list, entry, focusList) {
    picker?.close();
    page.querySelectorAll('input,button').forEach((control) => {
      control.disabled = true;
    });
    try {
      policy = await request('/message-priority/set', { list, entry });
      if (context.signal.aborted) return;
      feedback.textContent = '';
      draw(focusList);
    } catch {
      if (context.signal.aborted) return;
      showFeedback(context, feedback, () => t('saveError'), 'danger');
      reload.hidden = false;
    }
  }
  async function openPicker(list, section, add) {
    if (picker) {
      picker.close();
    }
    const box = element('div', 'priority-picker');
    const close = () => {
      box.remove();
      add.hidden = false;
      picker = undefined;
      add.focus();
    };
    let refreshResults = [];
    let pending = true;
    picker = {
      close,
      updateLocale() {
        search.placeholder = t('search');
        search.setAttribute('aria-label', t('search'));
        cancel.textContent = t('cancel');
        if (pending) progress.textContent = t('loading');
        for (const refresh of refreshResults) refresh();
      },
    };
    add.hidden = true;
    const search = element('input', 'url');
    search.type = 'search';
    search.placeholder = t('search');
    search.setAttribute('aria-label', t('search'));
    const cancel = button(t('cancel'), 'text-action', close);
    const head = element('header', '');
    head.append(search, cancel);
    const results = element('div', 'choices');
    const progress = element('small', 'feedback', t('loading'));
    progress.setAttribute('role', 'status');
    box.append(head, results, progress);
    box.onkeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    section.append(box);
    search.focus();
    try {
      const { items } = await request('/message-priority/candidates');
      if (context.signal.aborted || !box.isConnected) return;
      const available = items.filter((item) => !policy[list].some((saved) => same(item, saved)));
      const names = new Set();
      const duplicates = new Set();
      for (const item of items) {
        const key = item.type + ':' + label(item);
        if (names.has(key)) duplicates.add(key);
        names.add(key);
      }
      function filter() {
        refreshResults = [];
        results.replaceChildren();
        const term = search.value.trim().toLocaleLowerCase();
        const matches = available.filter((item) =>
          (label(item) + ' ' + item.id).toLocaleLowerCase().includes(term),
        );
        for (const item of matches.slice(0, 50)) {
          const choice = button('', 'choice', () => change(list, item, list));
          const name = element('span', '', label(item));
          name.title = item.type === 'rule' ? name.textContent : item.id;
          const other = list === 'attention' ? 'muted' : 'attention';
          const description = element('small');
          const duplicate = duplicates.has(item.type + ':' + label(item));
          bind(() => {
            name.textContent = label(item);
            name.title = item.type === 'rule' ? name.textContent : item.id;
            const caption = [t(item.type)];
            if (duplicate) caption.push(item.id);
            if (policy[other].some((saved) => same(item, saved)))
              caption.push(t('move') + ' ' + t(list));
            description.textContent = caption.join(' · ');
          }, refreshResults);
          choice.append(name, description);
          results.append(choice);
        }
        bind(() => {
          progress.textContent =
            matches.length > 50 ? t('refine') : matches.length ? '' : t('noMatches');
        }, refreshResults);
      }
      search.oninput = filter;
      filter();
    } catch {
      if (context.signal.aborted || !box.isConnected) return;
      showFeedback(context, progress, () => t('loadError'), 'danger');
      const retry = button(t('retry'), 'text-action', () => openPicker(list, section, add));
      bind(() => {
        retry.textContent = t('retry');
      }, refreshResults);
      results.append(retry);
    } finally {
      pending = false;
    }
  }
  void load();
  return {
    updateLocale() {
      reload.textContent = t('retry');
      if (loading) feedback.textContent = t('loading');
      for (const refresh of refreshPage) refresh();
      picker?.updateLocale();
    },
    unmount() {
      root.replaceChildren();
    },
  };
}
