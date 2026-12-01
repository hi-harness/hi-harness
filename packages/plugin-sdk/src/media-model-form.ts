import type { PluginUiModule } from './browser.js';
import type { JsonValue } from '@hh/contracts';
const messages = {
  'zh-CN': {
    enabled: '启用模型',
    model: '模型 ID',
    endpoint: '服务地址',
    save: '保存',
    edit: '配置',
    unset: '未配置',
    disabled: '已停用',
    saved: '已保存',
    failed: '操作失败，请重新打开设置并重试。',
    keyHint: '已保存密钥。可输入新密钥替换。',
    origin: '更换服务地址时，请重新输入密钥或勾选清除。',
    clear: '清除已保存的 API Key',
  },
  en: {
    enabled: 'Enable model',
    model: 'Model ID',
    endpoint: 'Service URL',
    save: 'Save',
    edit: 'Configure',
    unset: 'Unconfigured',
    disabled: 'Disabled',
    saved: 'Saved',
    failed: 'Could not complete the request. Reopen settings and try again.',
    keyHint: 'Key saved. Enter a new key to replace it.',
    origin: 'Enter a new key or clear the saved key when changing services.',
    clear: 'Clear saved API key',
  },
};

type FormDefinition = { model: string; zh: [string, string]; en: [string, string] };
type Saved = {
  enabled: boolean;
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
  revision: number;
};
export function mediaModelForm(definition: FormDefinition): PluginUiModule['mount'] {
  return (element, ctx) => {
    const english = ctx.locale === 'en';
    const t = messages[english ? 'en' : 'zh-CN'];
    const [title, detail] = english ? definition.en : definition.zh;
    const section = document.createElement('section');
    section.className = 'settings-group';
    // Only bundled labels go into the template. Model IDs and URLs use form properties.
    section.innerHTML = `<h2>${title}</h2><p>${detail}</p>
    <details><summary></summary><form class="media-model-form">
    <label><input name="enabled" type="checkbox"> ${t.enabled}</label>
    <label class="settings-form-field">${t.endpoint}<input name="baseUrl" required type="url"></label>
    <label class="settings-form-field">${t.model}<input name="model" maxlength="256" required></label>
    <label class="settings-form-field">API Key<input name="apiKey" type="password" autocomplete="new-password"></label>
    <label><input name="clear" type="checkbox"> ${t.clear}</label>
    <button class="pill" type="submit">${t.save}</button></form></details><p role="status"></p>`;
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = new URL('./style.css', import.meta.url).href;
    section.prepend(style);
    element.append(section);
    const form = section.querySelector('form')!;
    const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
    const summary = section.querySelector('summary')!;
    const status = section.querySelector('[role=status]')!;
    const submit = form.querySelector('button')!;
    let current: Saved | null = null;
    function render(value: JsonValue) {
      const config = value as Saved | null;
      current = config;
      field('enabled').checked = config?.enabled ?? true;
      field('model').value = config?.model ?? definition.model;
      field('baseUrl').value = config?.baseUrl ?? 'https://api.openai.com/v1';
      field('apiKey').value = '';
      field('apiKey').placeholder = config?.hasApiKey ? t.keyHint : 'API Key';
      field('clear').checked = false;
      field('clear').parentElement!.hidden = !config?.hasApiKey;
      summary.textContent =
        t.edit + ' · ' + (config ? (config.enabled ? config.model : t.disabled) : t.unset);
    }
    async function load() {
      submit.disabled = true;
      try {
        render(await ctx.client.request('GET', '/settings'));
        submit.disabled = false;
      } catch {
        status.textContent = t.failed;
      }
    }
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      const baseUrl = field('baseUrl').value.trim();
      const key = field('apiKey').value.trim();
      const clear = field('clear').checked;
      if (
        current?.hasApiKey &&
        !key &&
        !clear &&
        new URL(current.baseUrl).origin !== new URL(baseUrl).origin
      ) {
        status.textContent = t.origin;
        return;
      }
      submit.disabled = true;
      try {
        render(
          await ctx.client.request('POST', '/settings', {
            expectedRevision: current?.revision ?? null,
            enabled: field('enabled').checked,
            baseUrl,
            model: field('model').value.trim(),
            ...(clear ? { apiKey: null } : key ? { apiKey: key } : {}),
          }),
        );
        section.querySelector('details')!.open = false;
        status.textContent = t.saved;
      } catch {
        status.textContent = t.failed;
      } finally {
        submit.disabled = false;
      }
    };
    summary.textContent = t.edit;
    void load();
    return {
      unmount() {
        section.remove();
      },
    };
  };
}
