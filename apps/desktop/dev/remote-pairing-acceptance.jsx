import { createRoot } from 'react-dom/client';
import { accountRequest, rememberIdentity } from '../src/renderer/host/account-client.ts';
import { deviceClient } from '../src/renderer/host/chat-client.ts';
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
const guest = await accountRequest('session');
rememberIdentity(guest);
root.render(<MultiDeviceAccessSettings session={guest.session} />);
await wait('guest action', () => button('guestAction'));
if (find('.multi-device-qr-frame img')) throw Error('Guest received a QR');
await accountRequest('register', {
  username: 'browser@example.com',
  password: crypto.randomUUID(),
});
const status = await accountRequest('session');
rememberIdentity(status);
await deviceClient.updateDirectAccess({ enabled: true, host: '127.0.0.1', port: 0 });
for (const lang of ['zh-CN', 'en']) {
  await saveDesktopLanguage(lang);
  root.render(<MultiDeviceAccessSettings key={lang} session={status.session} />);
  for (const label of [t('settings.devices.hubPair'), t('settings.devices.encryptedPair')]) {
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
  }
}
await fetch('/done');
