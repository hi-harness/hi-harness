import { createRoot } from 'react-dom/client';
import { App } from '../src/renderer/app/App.tsx';
import { PetProvider } from '../src/renderer/pages/pets/pet-avatar.tsx';
import { DesktopToastLayer } from '../src/renderer/ui/result-toast.tsx';
import { accountRequest, rememberIdentity } from '../src/renderer/host/account-client.ts';
import { client } from '../src/renderer/host/chat-client.ts';
import { saveDesktopLanguage, t } from '../src/renderer/i18n/locale.ts';
import '../src/renderer/vendor/heroui-3.2.8.min.css';
import '../src/renderer/app/styles.css';
import '../src/renderer/app/ui-refinement.css';
import '../src/renderer/ui/dialog-layout.css';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const find = (selector) => document.querySelector(selector);
async function wait(label, check) {
  for (let i = 0; i < 250; i++) {
    const value = check();
    if (value) return value;
    await delay(40);
  }
  throw Error('Missing ' + label);
}
function fill(selector, value) {
  const input = find(selector);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
const { direct, relayUrl, hostToken, specs } = await (await fetch('/settings')).json();
const id = direct ? 'direct-lan-connector' : 'hub-connector',
  prefix = direct ? '#dl-' : '#hc-',
  hash = '#' + id + ':configure',
  spec = specs[Number(direct)];
const session = await accountRequest('session');
rememberIdentity(session);
const stage = sessionStorage.stage;
const username = 'guest-ui@example.com';
const password = crypto.randomUUID();

if (!stage) {
  await saveDesktopLanguage(direct ? 'en' : 'zh-CN');
  if (direct) {
    // Seed an independent account without a connector. The tested sign-in uses AccountForm.
    await accountRequest('register', { username, password });
    rememberIdentity(await accountRequest('session'));
    await accountRequest('local', {});
    rememberIdentity(await accountRequest('session'));
  }
  await client.installPlugin(spec);
  const connected = await client.pluginRequest(
    id,
    'POST',
    '/connect',
    direct ? { bindHost: '127.0.0.1', port: 0 } : { relayUrl, hostToken },
  );
  if (!connected.ok) throw Error('guest connect failed');
  sessionStorage.guest = session.session.account.accountId;
  history.replaceState(null, '', '#devices');
}
createRoot(find('#root')).render(
  <>
    <PetProvider>
      <App />
    </PetProvider>
    <DesktopToastLayer />
  </>,
);
const modal = '.multi-device-auth-drawer';
async function open(button) {
  button.click();
  const form = await wait('Phase 1 form', () => find(modal + ' form.account-form'));
  if (form.closest('.plugin-mount')) throw Error('form must be desktop owned');
  return form;
}
async function cancel() {
  find(modal + ' .detail-head-actions button').click();
  await wait('close', () => !find(modal));
}
const pluginButton = () =>
  Array.from(document.querySelectorAll('.settings-dialog nav button')).find((b) =>
    b.textContent.includes(direct ? 'Self-Hosted Direct' : '公网 Hub 接入'),
  );
if (!stage) {
  await open(await wait('settings upgrade', () => find('.multi-device-guest-card button')));
  await cancel();

  (await wait('plugin navigation', pluginButton)).click();
  const upgrade = () => find(prefix + 'upgrade');
  await wait('upgrade action', upgrade);
  if (
    location.hash !== hash ||
    !find(prefix + 'pair').disabled ||
    upgrade().textContent !== (direct ? 'Register or sign in' : '注册或登录正式账号')
  )
    throw Error('guest controls');
  const denied = await client.pluginRequest(id, 'POST', '/pair-invite', {}).catch((e) => e.message);
  if (denied !== 'forbidden') throw Error('guest gate');
  await open(upgrade());
  await cancel();
  if (location.hash !== hash || !upgrade()) throw Error('cancel left plugin');

  const form = await open(upgrade());
  if (direct) {
    Array.from(form.querySelectorAll('.auth-tabs button'))
      .find((b) => b.textContent === t('settings.accountForm.signIn'))
      .click();
    await wait('login', () => find(modal + ' input[autocomplete=current-password]'));
  }
  fill(modal + ' [name=username]', username);
  fill(modal + ' [name=password]', password);
  const transfer = find(modal + ' input[type=checkbox]');
  if (!transfer || transfer.checked) throw Error('transfer must be opt-in');
  if (!direct) transfer.click();
  await wait('explicit transfer selection', () => transfer.checked === !direct);
  sessionStorage.stage = 'submitted';

  form.querySelector('button[type=submit]').click();
  await delay(12000);
  throw Error('identity did not reload');
} else {
  const retained = session.session.account.accountId === sessionStorage.guest;
  if (location.hash !== hash || session.session.account.kind === 'local' || retained !== !direct)
    throw Error('unexpected account or return page');

  if (direct) {
    const manage = await wait('account-specific fallback', () =>
      find('.settings-content .settings-row-action'),
    );
    if (!find('.settings-content').textContent.includes('unavailable for this account'))
      throw Error('missing installation guidance');
    manage.click();
    await wait('plugin manager', () => location.hash === '#plugins');
    await client.installPlugin(spec);
    window.dispatchEvent(new Event('hh-plugins-changed'));
    (await wait('re-enabled plugin', pluginButton)).click();
  }
  await wait('reloaded connector', () => find(prefix + 'pair') && !find(prefix + 'upgrade'));
  const status = await client.pluginRequest(id, 'GET', '/status');
  if (status.pairingAccount !== 'eligible' || find(prefix + 'upgrade'))
    throw Error('eligibility not refreshed');
  if (!status.status.connected) {
    await wait('reconnect guidance', () =>
      find('.plugin-mount [role=status]')?.textContent.includes(
        direct ? 'start the service' : '连接 Hub',
      ),
    );
    if (direct) {
      fill('#dl-bind', '127.0.0.1');
      fill('#dl-port', '0');
    } else {
      fill('#hc-url', relayUrl);
      fill('#hc-host-tok', hostToken);
    }
    find(prefix + 'toggle').click();
  }
  (
    await wait(
      'enabled QR',
      () => find(prefix + 'pair')?.disabled === false && find(prefix + 'pair'),
    )
  ).click();
  await wait('real QR', () => find('.plugin-mount img')?.naturalWidth > 0);
  if (!find(prefix + 'link-native').value.startsWith('hhpair://v1?d='))
    throw Error('invalid pairing link');
  find(prefix + 'revoke-qr').click();
  await wait('QR cleared', () => !find('.plugin-mount img'));

  await fetch('/done');
}
