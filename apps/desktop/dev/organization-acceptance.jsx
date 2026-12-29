import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  OrganizationManager,
  OrganizationSettings,
} from '../src/renderer/app/organization-manager.js';
import { initializeLanguage, t } from '../src/renderer/i18n/locale.js';

function mockHost(windows, request) {
  if (!windows) {
    const postMessage = async ({ method, ...input }) => {
      if (method !== 'organization') throw Error('Unexpected Mac method');
      return request(input);
    };
    window.webkit = { messageHandlers: { hh: { postMessage } } };
    return () => delete window.webkit;
  }
  const webview = new EventTarget();
  webview.postMessage = ({ id, action, value }) => {
    if (action !== 'organization' || typeof value !== 'string')
      throw Error('Unexpected Windows request');
    const command = value.startsWith('{') ? JSON.parse(value) : { action: value };
    if (['install', 'changeSource'].includes(command.action) !== value.startsWith('{'))
      throw Error('Unexpected source command format');
    const reply = request(command);
    const data = { id, value: reply === null ? null : JSON.stringify(reply) };
    webview.dispatchEvent(new MessageEvent('message', { data }));
  };
  window.chrome.webview = webview;
  window.__hhWindowsHost = window.__hhInstalledWindows = true;
  return () => {
    delete window.chrome.webview;
    delete window.__hhWindowsHost;
    delete window.__hhInstalledWindows;
  };
}

export async function verifyOrganization(language, windows) {
  const source = {
    registry: 'https://registry.example.invalid/private/',
    packageName: '@example/office',
  };
  const details = {
    name: 'Office',
    permissions: ['login', 'channels'],
    plugins: [
      {
        id: 'mail',
        name: 'Mail',
        kind: 'channel',
        localization: { defaultLocale: 'en', translations: { 'zh-CN': { name: '邮件' } } },
      },
      { id: 'notes', name: 'Notes', kind: 'extension' },
    ],
  };
  const first = { id: 'office', version: '1.0.0', revision: 'a', source };
  const next = { ...first, version: '1.1.0', revision: 'b' };
  const empty = { personal: true, pending: false };
  const calls = [];
  const changes = [];
  let status = empty;
  let approve = false;
  let unavailable = false;
  const restore = mockHost(windows, ({ action, registry, packageName }) => {
    calls.push(action);
    if (action === 'status') return status;
    if (action === 'install') {
      if (registry !== source.registry || packageName !== source.packageName)
        throw Error('Wrong npm source');
      if (!approve) return null;
      status = { active: first, details, pending: true, personal: false };
    } else if (action === 'changeSource') {
      changes.push({ registry, packageName });
      if (unavailable) throw Error('Source unavailable');
      if (!approve) return null;
      status = {
        ...status,
        active: { ...status.active, source: { registry, packageName } },
        previous: status.active,
        pending: true,
      };
    } else if (action === 'check') {
      return {
        revision: status.active.revision,
        version: next.version,
        available: status.active === first,
      };
    } else if (action === 'update') {
      if (!approve) return null;
      status = { ...status, active: next, previous: first };
    } else if (action === 'rollback')
      status = { ...status, active: status.previous, previous: status.active };
    else if (action === 'uninstall') status = empty;
    else throw Error('Unexpected organization action ' + action);
    return status;
  });
  window.__hhOrganizationManager = true;
  document.documentElement.lang = window.__hhDesktopLanguage = language;
  initializeLanguage();
  const root = createRoot(document.getElementById('root'));
  const input = (name) => document.querySelector('input[name="' + name + '"]');
  const fill = (name, value) =>
    act(async () => {
      const field = input(name);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const button = (key, params) =>
    [...document.querySelectorAll('button')].find((el) => el.textContent === t(key, params));
  const click = async (key, params) => {
    const target = button(key, params);
    if (!target || target.disabled) throw Error('Unavailable organization action ' + key);
    await act(async () => target.click());
  };
  const expect = (...values) => {
    const text = document.querySelector('.organization-settings')?.textContent;
    for (const value of values)
      if (!text?.includes(value)) throw Error('Missing organization text ' + value);
  };
  try {
    await act(async () =>
      root.render(windows ? <OrganizationSettings /> : <OrganizationManager welcome />),
    );
    if (!windows) {
      const launch = document.querySelector('.organization-launch');
      if (
        launch?.getAttribute('aria-label') !== t('organization.title') ||
        !launch.textContent.includes(t('organization.welcomeHint'))
      )
        throw Error('Missing onboarding organization entry');
      await act(async () => launch.click());
    }
    expect(t('organization.empty'), t('organization.registry'), t('organization.packageName'));
    await fill('registry', 'http://insecure.example.invalid');
    await click('organization.install');
    expect(t('organization.invalidRegistry'));
    await fill('registry', source.registry);
    await fill('packageName', source.packageName + '@latest');
    await click('organization.install');
    expect(t('organization.invalidName'));
    if (calls.some((action) => action !== 'status')) throw Error('Invalid input reached host');
    await fill('packageName', source.packageName);
    await click('organization.install');
    if (calls.at(-1) !== 'install' || input('packageName')?.value !== source.packageName)
      throw Error('Cancelled install must retain the draft');
    approve = true;
    await click('organization.install');
    expect(
      details.name,
      source.registry,
      source.packageName,
      t('organization.version', first),
      t('organization.restart'),
      t('organization.contents', { count: 2 }),
      language === 'en' ? 'Mail' : '邮件',
      'Notes',
      t('organization.permission.channels'),
      t('organization.permission.login'),
    );
    if (button('settings.version.update')) throw Error('Update offered before checking');
    const before = calls.length;
    await click('settings.version.check');
    if (calls.slice(before).join() !== 'check') throw Error('Update check must be read only');
    expect(t('settings.version.available', next), t('organization.version', first));
    approve = false;
    await click('settings.version.update');
    expect(t('settings.version.available', next), t('organization.version', first));
    approve = true;
    await click('settings.version.update');
    expect(t('organization.version', next), t('settings.version.unchecked'));
    await click('settings.version.check');
    expect(t('organization.upToDate'));
    if (button('settings.version.update')) throw Error('No update is available');
    await click('organization.rollback', first);
    expect(t('organization.version', first));
    const registry = 'https://new.example.invalid/npm/';
    const packageName = '@example/office-desktop';
    await click('settings.version.check');
    expect(t('settings.version.available', next));
    await click('organization.changeSource');
    expect(t('organization.changeSourceHint'));
    if (
      input('registry').value !== source.registry ||
      input('packageName').value !== source.packageName ||
      !button('organization.reviewSource').disabled
    )
      throw Error('Source editor must open with the installed values and reject a no-op');
    await fill('registry', source.registry.slice(0, -1));
    if (!button('organization.reviewSource').disabled)
      throw Error('An equivalent registry is not a source change');
    await fill('registry', registry);
    await click('desktop.action.cancel');
    expect(source.registry, source.packageName, t('settings.version.available', next));
    if (changes.length) throw Error('Cancelling the form should not reach the host');

    await click('organization.changeSource');
    await fill('packageName', packageName + '@latest');
    await click('organization.reviewSource');
    expect(t('organization.invalidName'));
    if (changes.length) throw Error('Invalid source reached the host');
    await fill('packageName', packageName);
    approve = false;
    await click('organization.reviewSource');
    if (
      changes.at(-1)?.registry !== source.registry ||
      changes.at(-1)?.packageName !== packageName ||
      input('packageName').value !== packageName
    )
      throw Error('A cancelled rename must retain the draft');
    await fill('registry', registry);
    unavailable = true;
    approve = true;
    await click('organization.reviewSource');
    if (changes.length !== 2 || status.active !== first || input('registry').value !== registry)
      throw Error('Failed source verification must preserve installation and draft');
    unavailable = false;
    await click('organization.reviewSource');
    expect(registry, packageName, t('organization.restart'), t('settings.version.unchecked'));
    if (button('settings.version.update')) throw Error('Discard previous source update results');
    await click('organization.changeSource');
    await fill('registry', source.registry);
    await click('organization.reviewSource');
    expect(source.registry, packageName, t('organization.version', first));
    await click('organization.restoreSource');
    expect(registry, packageName);
    await click('organization.uninstall');
    expect(t('organization.empty'));
  } finally {
    await act(async () => root.unmount());
    delete window.__hhOrganizationManager;
    restore();
  }
}
