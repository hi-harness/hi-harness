import { mediaServices, type MediaKind } from './media-providers.js';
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
    loading: '正在读取配置…',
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
    loading: 'Loading settings…',
    loadFailed: 'Could not load. Select Configure to retry.',
  },
};
type Definition = { kind: MediaKind; zh: [string, string]; en: [string, string] };
type Saved = {
  enabled: boolean;
  model: string;
  baseUrl: string;
  revision: number;
  hasApiKey: boolean;
  models?: string[];
  verified?: boolean;
};
export function mediaModelForm(definition: Definition): PluginUiModule['mount'] {
  return (element, ctx) => {
    let locale: keyof typeof labels = ctx.locale === 'en' ? 'en' : 'zh';
    let t = labels[locale],
      [title, description] = definition[locale];
    const services = mediaServices(definition.kind);
    const image = definition.kind === 'image';
    let native = '',
      sourceLabel = '',
      external = '',
      signIn = '',
      custom = '',
      providerLabel = '';
    let nativeAvailable = false;
    function readCopy() {
      locale = ctx.locale === 'en' ? 'en' : 'zh';
      t = labels[locale];
      [title, description] = definition[locale];
      native = locale === 'en' ? 'Use GPT built-in image generation' : '使用 GPT 内置生图';
      sourceLabel = locale === 'en' ? 'Image source' : '生图来源';
      external = locale === 'en' ? 'Use external provider' : '使用外部供应商';
      signIn =
        locale === 'en'
          ? 'Sign in to Codex with ChatGPT to use this option.'
          : '使用 ChatGPT 账号登录 Codex 后可选。';
      custom = locale === 'en' ? 'Custom compatible service' : '自定义兼容服务';
      providerLabel = locale === 'en' ? 'Provider' : '供应商';
    }
    readCopy();
    const serviceFor = (url: string) =>
      services.find((service) => service.url === url.replace(/\/+$/, ''));
    const section = document.createElement('section');
    if (image) {
      section.className = 'settings-field-group';
      section.innerHTML = `<header class="settings-field-group-heading"><h3></h3></header>
        <div class="settings-group settings-rows-card"><button type="button" class="settings-navigation-row" aria-haspopup="dialog">
          <span class="settings-form-copy"><strong class="settings-form-label"></strong><span class="settings-form-description" role="status"></span></span>
          <span class="settings-navigation-action" data-action></span>
        </button></div>`;
      section.querySelector('h3')!.textContent = locale === 'en' ? 'Image generation' : '图像生成';
    } else {
      section.innerHTML = `<button type="button" class="setup-suite setup-model-card" aria-haspopup="dialog"><strong></strong><span class="setup-card-actions"><span data-action></span></span><span class="setup-model-caption" role="status"></span><span class="setup-model-description"></span></button>`;
      section.querySelector('.setup-model-description')!.textContent = description;
    }
    section.querySelector('strong')!.textContent = title;
    function notify(
      target: Element,
      key: keyof typeof t,
      tone: 'default' | 'danger',
      persistent = false,
    ) {
      if (ctx.showFeedback && target instanceof HTMLElement) {
        target.textContent = '';
        ctx.showFeedback(target, () => t[key], tone, persistent);
      } else target.textContent = t[key];
    }
    const edit = section.querySelector('button')!;
    const action = section.querySelector('[data-action]')!;
    const summary = section.querySelector('[role=status]')!;
    element.append(section);
    let current: Saved | null = null,
      loaded = false,
      dialog: HTMLDialogElement | undefined,
      refreshDialogCopy: (() => void) | undefined;
    function renderSummary() {
      if (image && !current?.enabled) {
        summary.textContent = nativeAvailable ? native : t.unset;
      } else {
        const source = current ? (serviceFor(current.baseUrl)?.name ?? custom) : t.unset;
        const model = current?.hasApiKey
          ? current.enabled
            ? current.verified
              ? current.model
              : t.pending
            : t.disabled
          : t.unset;
        summary.textContent = source === model ? source : [source, model].join(' · ');
      }
    }
    function render(value: JsonValue) {
      current = value as Saved | null;
      renderSummary();
      loaded = true;
    }
    async function load() {
      edit.disabled = true;
      summary.textContent = t.loading;
      try {
        const [value, available] = await Promise.all([
          ctx.client.request('GET', '/settings'),
          image ? ctx.canUseNativeGptImages?.().catch(() => false) : false,
        ]);
        nativeAvailable = available === true;
        render(value);
      } catch {
        loaded = false;
        notify(summary, 'loadFailed', 'danger', true);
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
        <div class="settings-form-body">${image ? `<div class="settings-form-field" role="radiogroup" aria-label="${sourceLabel}"><span data-source-caption>${sourceLabel}</span><label><input type="radio" name="imageSource" value="native"> <span data-native-caption>${native}</span></label>${nativeAvailable ? '' : `<small data-native-sign-in>${signIn}</small>`}<label><input type="radio" name="imageSource" value="external"> <span data-external-caption>${external}</span></label></div>` : ''}<label class="settings-form-field"> <span data-provider-caption>${providerLabel}</span><select name="provider"></select></label><label class="settings-form-field"><span class="settings-key-heading">API Key <a class="settings-key-link" data-key-link href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer">${locale === 'en' ? 'Get API key' : '获取密钥'}</a></span><input type="password" name="key" autocomplete="new-password" spellcheck="false"></label>

        <label class="settings-form-field"> <span data-endpoint-caption>${t.base}</span><input type="url" name="endpoint" required spellcheck="false"></label>
        <div class="settings-form-field" data-choice><span class="settings-key-heading"><label for="media-model-choice">${t.select}</label><button type="button" class="account-link" data-reload>${locale === 'en' ? 'Refresh' : '刷新'}</button></span><select id="media-model-choice" name="model"></select></div>
        <label data-enabled><input type="checkbox" name="enabled"> <span data-enabled-caption>${t.enabled}</span></label>
        <p role="status" aria-live="polite"></p></div>
        <footer class="settings-form-actions"><button type="button" data-clear>${t.clear}</button><button type="button" data-cancel>${t.cancel}</button><button type="submit"></button></footer></form>`;
      const form = modal.querySelector('form')!;
      const key = form.elements.namedItem('key') as HTMLInputElement;
      const provider = form.elements.namedItem('provider') as HTMLSelectElement;
      const builtinChoice = form.querySelector<HTMLInputElement>('[value="native"]');
      const externalChoice = form.querySelector<HTMLInputElement>('[value="external"]');
      if (builtinChoice && externalChoice) {
        builtinChoice.checked = nativeAvailable && !current?.enabled;
        externalChoice.checked = !builtinChoice.checked;
        builtinChoice.onchange = externalChoice.onchange = () => {
          invalidate();
        };
      }
      for (const service of services) provider.add(new Option(service.name, service.url));
      provider.add(new Option(custom, 'custom'));
      const url = form.elements.namedItem('endpoint') as HTMLInputElement;
      const enabled = form.elements.namedItem('enabled') as HTMLInputElement;
      const model = form.elements.namedItem('model') as HTMLSelectElement;
      const choice = modal.querySelector<HTMLElement>('[data-choice]')!;
      const enableRow = modal.querySelector<HTMLElement>('[data-enabled]')!;
      const status = modal.querySelector('[role=status]')!;
      const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
      const reload = form.querySelector<HTMLButtonElement>('[data-reload]')!;
      const clear = form.querySelector<HTMLButtonElement>('[data-clear]')!;
      const cancel = form.querySelector<HTMLButtonElement>('[data-cancel]')!;
      const end = () => modal.close();
      let verified = false,
        busy = false;
      url.value = current?.baseUrl ?? 'https://api.openai.com/v1';
      provider.value = serviceFor(url.value)?.url ?? 'custom';
      key.placeholder = current?.hasApiKey ? t.savedKey : 'API Key';
      enabled.checked = current?.hasApiKey ? current.enabled : true;
      modal.querySelector('h2')!.textContent = title;
      const help = image ? document.createElement('p') : undefined;
      if (help) {
        help.textContent = description;
        form.querySelector('.settings-form-body')!.prepend(help);
      }
      const reusableKey = () =>
        Boolean(current?.hasApiKey && url.value.trim() === current.baseUrl && !key.value.trim());
      function fillModels(ids: readonly string[], selected: string) {
        model.replaceChildren(new Option(t.select, ''));
        for (const id of ids) model.add(new Option(id, id));
        model.value = ids.includes(selected) ? selected : '';
      }
      function restoreModels() {
        if (!current || !reusableKey()) return;
        fillModels(current.models ?? (current.verified ? [current.model] : []), current.model);
        verified = Boolean(current.verified || current.models?.length);
      }
      reload.onclick = async () => {
        if (!current || busy || !reusableKey()) return;
        busy = true;
        refresh();
        status.textContent = t.checking;
        const selected = model.value;
        try {
          const result = await ctx.client.request('POST', '/models/refresh', {
            expectedRevision: current.revision,
          });
          if (ctx.signal.aborted) return;
          render(result);
          if (!modal.open) return;
          const ids = current.models ?? [];
          fillModels(ids, selected);
          verified = true;
          if (ids.length) status.textContent = '';
          else notify(status, 'empty', 'danger', true);
        } catch {
          notify(status, 'failed', 'danger', true);
        } finally {
          busy = false;
          refresh();
        }
      };
      const selects = [
        ctx.mountSelect?.(provider, providerLabel),
        ctx.mountSelect?.(model, t.select),
      ];
      function refresh() {
        // Explicit display keeps the host's grid field style from overriding hidden.
        const builtin = builtinChoice?.checked === true;
        if (builtinChoice) builtinChoice.disabled = busy || !nativeAvailable;
        if (externalChoice) externalChoice.disabled = busy;
        form.querySelector<HTMLElement>('[data-key-link]')!.style.display =
          !builtin && provider.value === 'https://api.openai.com/v1' ? '' : 'none';
        provider.parentElement!.style.display = builtin ? 'none' : '';
        key.parentElement!.style.display = builtin ? 'none' : '';
        url.parentElement!.style.display = !builtin && provider.value === 'custom' ? '' : 'none';
        reload.hidden = !reusableKey();
        reload.disabled = busy;
        choice.style.display = !builtin && (verified || reusableKey()) ? '' : 'none';
        enableRow.style.display = !image && verified ? '' : 'none';
        clear.hidden = builtin || !current?.hasApiKey || current.baseUrl !== url.value;
        provider.disabled =
          key.disabled =
          url.disabled =
          model.disabled =
          enabled.disabled =
          clear.disabled =
            busy;
        url.disabled = builtin || busy || provider.value !== 'custom';
        selects.forEach((select) => select?.update());
        submit.textContent =
          builtin || verified
            ? t.save
            : busy
              ? t.checking
              : reusableKey()
                ? locale === 'en'
                  ? 'Reload models'
                  : '刷新模型列表'
                : t.verify;
        const reuse = current?.hasApiKey && url.value.trim() === current.baseUrl;
        submit.disabled =
          busy ||
          (!builtin &&
            (verified ? !model.value : !url.validity.valid || (!key.value.trim() && !reuse)));
      }
      refreshDialogCopy = () => {
        const captions = {
          h2: title,
          '[data-source-caption]': sourceLabel,
          '[data-native-caption]': native,
          '[data-external-caption]': external,
          '[data-native-sign-in]': signIn,
          '[data-provider-caption]': providerLabel,
          '[data-endpoint-caption]': t.base,
          '[data-enabled-caption]': t.enabled,
          '[data-key-link]': locale === 'en' ? 'Get API key' : '获取密钥',
          'label[for=media-model-choice]': t.select,
          '[data-reload]': locale === 'en' ? 'Refresh' : '刷新',
          '[data-clear]': t.clear,
          '[data-cancel]': t.cancel,
          'option[value=custom]': custom,
          'option[value=""]': t.select,
        };
        for (const [selector, text] of Object.entries(captions)) {
          const node = modal.querySelector(selector);
          if (node) node.textContent = text;
        }
        modal.setAttribute('aria-label', title);
        form.querySelector('[role=radiogroup]')?.setAttribute('aria-label', sourceLabel);
        provider.setAttribute('aria-label', providerLabel);
        model.setAttribute('aria-label', t.select);
        key.placeholder =
          current?.hasApiKey && current.baseUrl === url.value ? t.savedKey : 'API Key';
        if (help) help.textContent = description;
        refresh();
      };
      function invalidate() {
        verified = false;
        model.replaceChildren();
        restoreModels();
        status.textContent = '';
        refresh();
      }
      provider.onchange = () => {
        key.value = '';
        url.value =
          provider.value === 'custom'
            ? current && !serviceFor(current.baseUrl)
              ? current.baseUrl
              : ''
            : provider.value;
        url.required = provider.value === 'custom';
        key.placeholder =
          current?.hasApiKey && current.baseUrl === url.value ? t.savedKey : 'API Key';
        invalidate();
      };
      key.oninput = url.oninput = () => {
        invalidate();
      };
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
        selects.forEach((select) => select?.unmount());
        modal.remove();
        if (dialog === modal) {
          dialog = undefined;
          refreshDialogCopy = undefined;
        }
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
          notify(status, 'saveFailed', 'danger');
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
        const saving = builtinChoice?.checked || verified;
        const credentials = {
          baseUrl: url.value.trim(),
          ...(key.value.trim() ? { apiKey: key.value.trim() } : {}),
        };
        busy = true;
        refresh();
        cancel.disabled = saving;
        status.textContent = '';
        try {
          if (builtinChoice?.checked) {
            if (current?.enabled)
              await apply({
                enabled: false,
                model: current.model,
                baseUrl: current.baseUrl,
                expectedRevision: current.revision,
              });
            else end();
          } else if (saving) {
            await apply({
              ...credentials,
              model: model.value,
              enabled: image || enabled.checked,
              expectedRevision: current?.revision ?? null,
            });
          } else {
            const ids = await ctx.client.request('POST', '/models', credentials);
            if (!modal.open) return;
            if (!Array.isArray(ids) || !ids.length) {
              notify(status, 'empty', 'danger', true);
              return;
            }
            model.replaceChildren(new Option(t.select, ''));
            for (const id of ids) if (typeof id === 'string') model.add(new Option(id, id));
            if (
              current?.verified &&
              current.baseUrl === url.value &&
              Array.from(model.options).some((o) => o.value === current!.model)
            )
              model.value = current.model;
            verified = true;
          }
        } catch {
          notify(status, saving ? 'saveFailed' : 'failed', 'danger', !saving);
        } finally {
          busy = false;
          cancel.disabled = false;
          refresh();
          if (verified && !saving) model.focus();
        }
      };
      document.body.append(modal);
      restoreModels();
      refresh();
      modal.showModal();
      (builtinChoice?.checked ? builtinChoice : (externalChoice ?? provider)).focus();
    }
    action.textContent = t.configure;
    edit.onclick = async () => {
      if (!loaded) await load();
      if (loaded && !dialog && !ctx.signal.aborted) open();
    };
    void load();
    return {
      updateLocale() {
        readCopy();
        const header = section.querySelector('h3');
        if (header) header.textContent = locale === 'en' ? 'Image generation' : '图像生成';
        const caption = section.querySelector('.setup-model-description');
        if (caption) caption.textContent = description;
        section.querySelector('strong')!.textContent = title;
        action.textContent = t.configure;
        if (loaded) renderSummary();
        else if (edit.disabled) summary.textContent = t.loading;
        refreshDialogCopy?.();
      },
      unmount() {
        dialog?.close();
        dialog?.remove();
        section.remove();
      },
    };
  };
}
