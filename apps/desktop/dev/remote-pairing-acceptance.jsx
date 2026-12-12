import { createRoot } from 'react-dom/client';
import { accountRequest, rememberIdentity } from '../src/renderer/host/account-client.ts';
import { client } from '../src/renderer/host/chat-client.ts';
import { MultiDeviceAccessSettings } from '../src/renderer/pages/settings/multi-device-access.tsx';
import { saveDesktopLanguage, t } from '../src/renderer/i18n/locale.ts';
const root = createRoot(document.querySelector('#root'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait(name, fn) {
  for (let i = 0; i < 200; i++) {
    const val = fn();
    if (val) return val;
    await delay(30);
  }
  throw Error('missing ' + name);
}

const find = (selector) => document.querySelector(selector);
const button = (key) =>
  Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent.trim() === t('settings.devices.' + key),
  );
const settings = await (await fetch('/settings')).json();
rememberIdentity(await accountRequest('session'));
for (const spec of settings.specs) await client.installPlugin(spec);
for (const lang of ['zh-CN', 'en'])
  for (const direct of [false, true]) {
    const kind = direct ? 'direct-plugin' : 'plugin',
      prefix = direct ? 'dl' : 'hc',
      id = direct ? 'direct-lan-connector' : 'hub-connector';
    let sent = 0;
    const request = (method, path, body) => {
      if (path === '/pair-invite') sent++;
      return client.pluginRequest(id, method, path, body);
    };
    const result = await request(
      'POST',
      '/connect',
      direct
        ? { bindHost: '127.0.0.1', port: 0 }
        : { relayUrl: settings.relayUrl, hostToken: settings.hostToken },
    );
    if (!result.ok) throw Error('guest connect ' + result.code);
    const { mount } = await import('/' + kind + '/ui/index.js');
    const page = mount(find('#plugin'), { locale: lang, client: { request } });
    const path =
      lang === 'en'
        ? 'Settings → Multi-device → Sign in or create account'
        : '设置 → 多端连接 → 注册或登录账号';
    await wait('guest hint', () => find('#plugin').textContent.includes(path));
    const btn = find('#' + prefix + '-pair');
    btn.click();
    if (
      !btn.disabled ||
      sent ||
      find('#plugin img') ||
      /forbidden|Connection Error|连接异常/.test(find('#plugin').textContent)
    )
      throw Error('misleading guest UI');
    page.unmount();
    await request('POST', '/disconnect', {});
  }
await accountRequest('register', {
  username: 'browser@example.com',
  password: crypto.randomUUID(),
});
const status = await accountRequest('session');
rememberIdentity(status);
for (const spec of settings.specs) await client.installPlugin(spec);
for (const lang of ['zh-CN', 'en']) {
  await saveDesktopLanguage(lang);
  root.render(<MultiDeviceAccessSettings key={lang} session={status.session} />);
  const label = lang === 'en' ? 'Pair via built-in Hub' : '通过内置 Hub 配对';
  const row = await wait('hub row', () =>
    Array.from(document.querySelectorAll('section.settings-form-row')).find((r) =>
      r.textContent.includes(label),
    ),
  );
  row.querySelector('button').click();
  const qr = () => find('.multi-device-qr-frame img');
  const first = await wait('built-in QR', () => qr()?.naturalWidth > 0 && qr().src);
  button('refreshQr').click();
  await wait('refreshed QR', () => qr()?.naturalWidth > 0 && qr().src !== first);
  button('revokeQrAndHide').click();
  await wait('hide QR', () => !qr());
  for (const direct of [false, true]) {
    const kind = direct ? 'direct-plugin' : 'plugin',
      prefix = direct ? 'dl' : 'hc',
      id = direct ? 'direct-lan-connector' : 'hub-connector';
    const request = (...args) => client.pluginRequest(id, ...args);
    const result = await request(
      'POST',
      '/connect',
      direct
        ? { bindHost: '127.0.0.1', port: 0 }
        : { relayUrl: settings.relayUrl, hostToken: settings.hostToken },
    );
    if (!result.ok) throw Error('connect ' + result.code);
    const { mount } = await import('/' + kind + '/ui/index.js');
    const page = mount(find('#plugin'), { locale: lang, client: { request } });
    const b = await wait(
      'pair',
      () => find('#' + prefix + '-pair')?.disabled === false && find('#' + prefix + '-pair'),
    );
    await fetch('/without-host-credential', { method: 'POST' });
    b.click();
    await wait('host authorization hint', () =>
      find('#plugin').textContent.includes(
        lang === 'en' ? 'Host authorization is required' : '当前桌面端没有主机管理权限',
      ),
    );
    if (
      find('#plugin img') ||
      /forbidden|Connection Error|连接异常/.test(find('#plugin').textContent)
    )
      throw Error('misleading host UI');
    find('#' + prefix + '-pair').click();
    await wait('plugin QR', () => find('#plugin img')?.naturalWidth > 0);
    if (!find('#' + prefix + '-link-native').value.startsWith('hhpair://v1?d='))
      throw Error('invalid pairing link');
    find('#' + prefix + '-revoke-qr').click();
    await wait('clear', () => !find('#plugin img'));
    page.unmount();
    await request('POST', '/disconnect', {});
  }
}
await fetch('/done');
