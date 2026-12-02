import type { PluginUiModule } from './browser.js';
import type { JsonValue } from '@hh/contracts';

const labels = {
  zh: {
    configure: '配置',
    edit: '编辑',
    unset: '未配置',
    disabled: '已停用',
    base: '服务地址',
    verify: '验证 Key 并获取模型',
    checking: '正在获取模型…',
    pending: '待验证',
    select: '选择模型',
    empty: '该服务没有返回适用于此功能的模型。',
    failed: '无法获取模型，请检查服务地址、API Key 和模型列表权限。',
    savedKey: '已保存，可输入新 Key 替换',
    clear: '清除密钥',
    enabled: '启用模型',
    save: '保存',
    cancel: '取消',
    saveFailed: '保存失败，请重新打开配置后重试。',
    loadFailed: '读取失败，点击配置重试。',
  },
  en: {
    configure: 'Configure',
    edit: 'Edit',
    unset: 'Not configured',
    disabled: 'Disabled',
    base: 'Service URL',
    verify: 'Verify key and get models',
    checking: 'Getting models…',
    pending: 'Verification needed',
    select: 'Select a model',
    empty: 'The service returned no models for this feature.',
    failed: 'Could not get models. Check the URL, key and model-list permissions.',
    savedKey: 'Key saved. Enter a new key to replace it',
    clear: 'Remove key',
    enabled: 'Enable model',
    save: 'Save',
    cancel: 'Cancel',
    saveFailed: 'Could not save. Reopen settings and try again.',
    loadFailed: 'Could not load. Select Configure to retry.',
  },
};
type Definition = { zh: [string, string]; en: [string, string] };
type Saved = {
  enabled: boolean;
  model: string;
  baseUrl: string;
  revision: number;
  hasApiKey: boolean;
  verified?: boolean;
};
export function mediaModelForm(definition: Definition): PluginUiModule['mount'] {
  return (element, ctx) => {
    const locale = ctx.locale === 'en' ? 'en' : 'zh';
    const t = labels[locale],
      [title, description] = definition[locale];
    const section = document.createElement('section');
    section.className = 'settings-group runtime-conversation-models';
    section.innerHTML = `<header class="model-settings-header"><div><h2></h2><p></p></div><button type="button" class="pill" aria-haspopup="dialog"></button></header><dl class="model-configuration-summary"><dt>${locale === 'en' ? 'Model' : '模型'}</dt><dd></dd></dl>`;
    section.querySelector('h2')!.textContent = title;
    section.querySelector('p')!.textContent = description;
    const edit = section.querySelector('button')!;
    const summary = section.querySelector('dd')!;
    element.append(section);
    let current: Saved | null = null,
      loaded = false,
      dialog: HTMLDialogElement | undefined;
    function render(value: JsonValue) {
      current = value as Saved | null;
      edit.textContent = current?.hasApiKey ? t.edit : t.configure;
      summary.textContent = current?.hasApiKey
        ? current.enabled
          ? current.verified
            ? current.model
            : t.pending
          : t.disabled
        : t.unset;
      loaded = true;
    }
    async function load() {
      edit.disabled = true;
      try {
        render(await ctx.client.request('GET', '/settings'));
      } catch {
        loaded = false;
        summary.textContent = t.loadFailed;
      } finally {
        edit.disabled = false;
      }
    }
    function open() {
      const modal = document.createElement('dialog');
      dialog = modal;
      modal.className = 'settings-form-dialog';
      modal.setAttribute('aria-label', title);
      modal.innerHTML = `<form><header class="settings-form-heading"><h2></h2></header>
        <div class="settings-form-body"><label class="settings-form-field">API Key<input type="password" name="key" autocomplete="new-password" spellcheck="false"></label>
        <label class="settings-form-field">${t.base}<input type="url" name="endpoint" required spellcheck="false"></label>
        <label class="settings-form-field" data-choice>${t.select}<select name="model"></select></label>
        <label data-enabled><input type="checkbox" name="enabled"> ${t.enabled}</label>
        <p role="status" aria-live="polite"></p></div>
        <footer class="settings-form-actions"><button type="button" data-clear>${t.clear}</button><button type="button" data-cancel>${t.cancel}</button><button type="submit"></button></footer></form>`;
      const form = modal.querySelector('form')!;
      const key = form.elements.namedItem('key') as HTMLInputElement;
      const url = form.elements.namedItem('endpoint') as HTMLInputElement;
      const enabled = form.elements.namedItem('enabled') as HTMLInputElement;
      const model = form.elements.namedItem('model') as HTMLSelectElement;
      const choice = modal.querySelector<HTMLElement>('[data-choice]')!;
      const enableRow = modal.querySelector<HTMLElement>('[data-enabled]')!;
      const status = modal.querySelector('[role=status]')!;
      const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
      const clear = form.querySelector<HTMLButtonElement>('[data-clear]')!;
      const cancel = form.querySelector<HTMLButtonElement>('[data-cancel]')!;
      const end = () => modal.close();
      let verified = false,
        busy = false;
      url.value = current?.baseUrl ?? 'https://api.openai.com/v1';
      key.placeholder = current?.hasApiKey ? t.savedKey : 'API Key';
      enabled.checked = current?.hasApiKey ? current.enabled : true;
      modal.querySelector('h2')!.textContent = title;
      function refresh() {
        // Explicit display keeps the host's grid field style from overriding hidden.
        choice.style.display = verified ? '' : 'none';
        enableRow.style.display = verified ? '' : 'none';
        clear.hidden = !current?.hasApiKey;
        key.disabled = url.disabled = model.disabled = enabled.disabled = clear.disabled = busy;
        submit.textContent = verified ? t.save : busy ? t.checking : t.verify;
        const reuse = current?.hasApiKey && url.value.trim() === current.baseUrl;
        submit.disabled =
          busy || (verified ? !model.value : !url.validity.valid || (!key.value.trim() && !reuse));
      }
      function invalidate() {
        verified = false;
        model.replaceChildren();
        status.textContent = '';
        refresh();
      }
      key.oninput = url.oninput = invalidate;
      model.onchange = refresh;
      cancel.onclick = end;
      modal.onkeydown = (e) => {
        if (e.key === 'Escape') e.stopPropagation();
      };
      modal.oncancel = (e) => {
        if (busy) e.preventDefault();
      };
      modal.onclose = () => {
        key.value = '';
        modal.remove();
        if (dialog === modal) dialog = undefined;
        edit.focus();
      };
      async function apply(body: Record<string, JsonValue>) {
        const result = await ctx.client.request('POST', '/settings', body);
        if (modal.open) {
          render(result);
          end();
        }
      }
      clear.onclick = async () => {
        if (!current || busy) return;
        busy = true;
        refresh();
        cancel.disabled = true;
        try {
          await apply({
            expectedRevision: current.revision,
            baseUrl: current.baseUrl,
            model: current.model,
            apiKey: null,
            enabled: false,
          });
        } catch {
          status.textContent = t.saveFailed;
        } finally {
          busy = false;
          cancel.disabled = false;
          refresh();
        }
      };
      form.onsubmit = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (submit.disabled) return;
        const saving = verified;
        const credentials = {
          baseUrl: url.value.trim(),
          ...(key.value.trim() ? { apiKey: key.value.trim() } : {}),
        };
        busy = true;
        refresh();
        cancel.disabled = saving;
        status.textContent = '';
        try {
          if (saving) {
            await apply({
              ...credentials,
              model: model.value,
              enabled: enabled.checked,
              expectedRevision: current?.revision ?? null,
            });
          } else {
            const ids = await ctx.client.request('POST', '/models', credentials);
            if (!modal.open) return;
            if (!Array.isArray(ids) || !ids.length) {
              status.textContent = t.empty;
              return;
            }
            model.replaceChildren(new Option(t.select, ''));
            for (const id of ids) if (typeof id === 'string') model.add(new Option(id, id));
            if (
              current?.verified &&
              Array.from(model.options).some((o) => o.value === current!.model)
            )
              model.value = current.model;
            verified = true;
          }
        } catch {
          status.textContent = saving ? t.saveFailed : t.failed;
        } finally {
          busy = false;
          cancel.disabled = false;
          refresh();
          if (verified && !saving) model.focus();
        }
      };
      document.body.append(modal);
      refresh();
      modal.showModal();
      key.focus();
    }
    edit.textContent = t.configure;
    edit.onclick = async () => {
      if (!loaded) await load();
      if (loaded && !dialog && !ctx.signal.aborted) open();
    };
    void load();
    return {
      unmount() {
        dialog?.close();
        dialog?.remove();
        section.remove();
      },
    };
  };
}
