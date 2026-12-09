const groups = {
  im: ['聊天消息', 'Chat'],
  mail: ['邮件', 'Mail'],
  oa: ['审批', 'Approvals'],
  todo: ['待办', 'Tasks'],
  calendar: ['日历', 'Calendar'],
  doc: ['云文档', 'Documents'],
};
import { accountsPanel } from './accounts.js';
export function mount(element, context) {
  if (context.contributionId === 'accounts') return accountsPanel(element, context);
  const section = context.contributionId;
  const local = (zh, eng) => (context.locale === 'en' ? eng : zh);
  let refreshLabels = [];
  function updateLabel(refresh) {
    refreshLabels.push(refresh);
    refresh();
  }
  const form = document.createElement('div');
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  element.replaceChildren(form, status);
  let statusCopy;
  function setStatus(copy) {
    statusCopy = copy;
    status.textContent = copy?.() ?? '';
  }
  function notify(copy, tone) {
    if (context.showFeedback) {
      setStatus();
      context.showFeedback(status, copy, tone);
    } else setStatus(copy);
  }
  let active = true;
  let selectedAccount;
  function show(data, restoreFocus = false) {
    form.replaceChildren();
    refreshLabels = [];
    if (data.connected === false) {
      setStatus(() => local('连接钉钉后可修改设置。', 'Connect DingTalk to change settings.'));
      return;
    }
    setStatus();
    if (data.accounts?.length) {
      const choice = data.accounts.find((a) => a.account === selectedAccount) || data.accounts[0];
      selectedAccount = choice.account;
      if (data.accounts.length > 1) {
        const picker = document.createElement('div');
        picker.className = 'dingtalk-account-picker';
        const label = document.createElement('span');
        updateLabel(() => {
          label.textContent = local('连接账号', 'Connected account');
        });
        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'dingtalk-account-trigger';
        const menu = document.createElement('div');
        menu.className = 'dingtalk-account-menu';
        menu.setAttribute('role', 'group');
        updateLabel(() => menu.setAttribute('aria-label', label.textContent));
        menu.hidden = true;
        function close() {
          menu.hidden = true;
          trigger.setAttribute('aria-expanded', 'false');
        }
        close();
        let current;
        for (const a of data.accounts) {
          const accountLabel = () =>
            a.name +
            ' · ' +
            (a.organization || local('组织名称未知', 'Organization name unavailable'));
          const option = document.createElement('button');
          option.type = 'button';
          updateLabel(() => {
            option.textContent = accountLabel();
          });
          option.setAttribute('aria-pressed', String(a.account === selectedAccount));
          option.onpointerdown = (event) => event.preventDefault();
          option.onclick = () => {
            selectedAccount = a.account;
            show(data, true);
          };
          menu.append(option);
          if (a.account === selectedAccount) {
            current = option;
            updateLabel(() => {
              const name = accountLabel();
              trigger.textContent = name;
              trigger.setAttribute('aria-label', label.textContent + ' · ' + name);
            });
          }
        }
        trigger.onclick = () => {
          if (!menu.hidden) {
            close();
            return;
          }
          menu.hidden = false;
          trigger.setAttribute('aria-expanded', 'true');
          current.focus();
        };
        picker.onfocusout = (event) => {
          if (!picker.contains(event.relatedTarget)) close();
        };
        picker.onkeydown = (event) => {
          if (!['ArrowDown', 'ArrowUp', 'Escape'].includes(event.key)) return;
          if (menu.hidden && event.key === 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === 'Escape') {
            close();
            trigger.focus();
          } else if (menu.hidden) {
            trigger.click();
          } else {
            const options = [...menu.children];
            const index = options.indexOf(event.target);
            const offset = event.key === 'ArrowDown' ? 1 : -1;
            options[(index + offset + options.length) % options.length].focus();
          }
        };
        const control = document.createElement('div');
        control.className = 'dingtalk-account-control';
        control.append(trigger, menu);
        picker.append(label, control);
        form.append(picker);
        if (restoreFocus) trigger.focus();
      }
      draw(choice);
      return;
    }
    draw(data);
  }
  function draw(data) {
    for (const { group, options } of data.groups) {
      const fieldset = document.createElement('fieldset');
      fieldset.className = 'channel-option-group';
      const title = document.createElement('legend');
      updateLabel(() => {
        title.textContent = local(...groups[group]);
      });
      fieldset.append(title);
      for (const option of options) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = option.enabled;
        const caption = document.createTextNode('');
        updateLabel(() => {
          caption.data = local(...option.label);
        });
        label.append(input, caption);
        fieldset.append(label);
        input.onchange = async () => {
          const enabled = input.checked;
          const fields = form.querySelectorAll('fieldset,.dingtalk-account-trigger');
          fields.forEach((field) => (field.disabled = true));
          setStatus(() => local('正在保存…', 'Saving…'));
          try {
            const result = await context.client.request('POST', '/' + section, {
              account: data.account,
              id: option.id,
              enabled,
            });
            if (!active) return;
            if (result.connected === false) {
              show(result);
              return;
            }
            // 保留当前焦点，同时反映其他窗口刚保存的设置。
            data.groups = result.groups;
            const inputs = form.querySelectorAll('input');
            result.groups
              .flatMap((g) => g.options)
              .forEach((v, i) => {
                inputs[i].checked = v.enabled;
              });
            notify(() => local('已保存', 'Saved'), 'default');
          } catch {
            if (active)
              await load(() =>
                local(
                  '保存未确认，已重新读取当前设置。',
                  'Save could not be confirmed. Current settings were reloaded.',
                ),
              );
          } finally {
            fields.forEach((field) => (field.disabled = false));
          }
        };
      }
      form.append(fieldset);
    }
  }
  async function load(message) {
    setStatus(() => local('正在读取…', 'Loading…'));
    try {
      const data = await context.client.request('GET', '/' + section);
      if (!active) return;
      show(data);
      if (message && data.connected !== false) notify(message, 'danger');
    } catch {
      if (!active) return;
      const retry = document.createElement('button');
      retry.className = 'pill';
      refreshLabels = [];
      updateLabel(() => {
        retry.textContent = local('重试', 'Retry');
      });
      retry.onclick = () => void load();
      form.replaceChildren(retry);
      notify(() => local('暂时无法读取钉钉设置。', 'Could not load DingTalk settings.'), 'danger');
    }
  }
  void load();
  return {
    updateLocale() {
      for (const refresh of refreshLabels) refresh();
      status.textContent = statusCopy?.() ?? '';
    },
    unmount() {
      active = false;
      element.replaceChildren();
    },
  };
}
