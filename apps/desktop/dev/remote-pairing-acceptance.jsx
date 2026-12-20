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
if (
  find(
    '.multi-device-qr-frame img, .multi-device-root, input[name=hostToken], input[name=serviceName]',
  )
)
  throw Error('Guest received host controls');
await accountRequest('register', {
  username: 'browser@example.com',
  password: crypto.randomUUID(),
});
const status = await accountRequest('session');
rememberIdentity(status);
const direct = () => find('.multi-device-direct');
const hub = () => find('.multi-device-hub');
const toggle = (section) =>
  section().closest('.settings-field-group').querySelector('[role=switch]');
function field(name, value) {
  const input = find('[name=' + name + ']');
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
async function switchTo(section, on) {
  const control = toggle(section);
  if (control.getAttribute('aria-checked') !== String(on)) control.click();
  await wait(
    'switch ' + on,
    () => !control.disabled && control.getAttribute('aria-checked') === String(on),
  );
}
for (const lang of ['zh-CN', 'en']) {
  await saveDesktopLanguage(lang);
  root.render(<MultiDeviceAccessSettings key={lang} session={status.session} />);
  await wait(
    'localized fields',
    () =>
      hub() &&
      button('saveName') &&
      document.body.textContent.includes(t('settings.devices.serviceName')),
  );
  if (direct().open || find('[name=keyFile]')) throw Error('Unexpected advanced fields');
  if (lang === 'zh-CN') {
    if (!hub().open || !toggle(hub).disabled || !find('input[name=hostToken][type=password]'))
      throw Error('Hub setup missing');
    field('serviceName', '家里 Mac');
    button('saveName').click();
    await wait(
      'service name save',
      () => !button('saveName').disabled && find('[name=serviceName]').defaultValue === '家里 Mac',
    );
    await switchTo(direct, true);
    if ((await deviceClient.directAccessStatus()).hub.enabled)
      throw Error('Direct also enabled Hub');
    field('relayUrl', __TEST_RELAY__.url);
    field('hostToken', __TEST_RELAY__.token);
    button('saveHub').click();
    await wait('hub saved', () => !hub().open && !toggle(hub).disabled);
    if (find('input[name=hostToken]').value) throw Error('Host Token was echoed');
  }
  if (find('[name=serviceName]').value !== '家里 Mac') throw Error('Lost service name');
  direct().querySelector('summary').click();
  await wait(
    'expanded',
    () => direct().open && find('[name=host]') && find('[name=port]').value === '0',
  );
  direct().querySelector('summary').click();
  await wait('collapsed', () => !direct().open);
  await switchTo(direct, true);
  await switchTo(hub, true);
  await wait('hub connected', () =>
    hub()
      .closest('.settings-field-group')
      .textContent.includes(t('settings.devices.hub.connected')),
  );
  const qr = () => find('.multi-device-qr-frame img');
  const visibleCode = (transport) => {
    const title = t('settings.devices.qrTitle.' + transport);
    const image = qr();
    return (
      image?.naturalWidth &&
      image.alt === title &&
      find('.multi-device-qr-panel h4')?.textContent === title &&
      image.src
    );
  };
  for (const [label, transport] of [
    ['hubPair', 'hub'],
    ['encryptedPair', 'direct-e2ee'],
  ]) {
    const row = await wait('pair row', () =>
      Array.from(document.querySelectorAll('section.settings-form-row')).find(
        (r) =>
          r.textContent.includes(t('settings.devices.' + label)) &&
          !r.querySelector('button').disabled,
      ),
    );
    row.querySelector('button').click();
    const first = await wait('built-in QR', () => visibleCode(transport));
    button('refreshQr').click();
    await wait('refreshed QR', () => visibleCode(transport) && qr().src !== first);
    button('revokeQrAndHide').click();
    await wait('hide QR', () => !qr());
  }
  direct().querySelector('summary').click();
  direct().closest('.settings-field-group').querySelector('button.primary').click();
  await wait('Direct before TLS', () => visibleCode('direct-e2ee'));
  button('tlsPair').click();
  const firstTls = await wait('legacy QR', () => visibleCode('tls'));
  if (
    !direct().open ||
    qr().getBoundingClientRect().top < button('tlsPair').getBoundingClientRect().bottom
  )
    throw Error('Legacy code must follow its entry with settings expanded');
  direct().querySelector('summary').click();
  if (visibleCode('tls') !== firstTls) throw Error('Collapsing settings replaced the legacy code');
  button('tlsPair').click();
  await wait('replacement legacy code', () => visibleCode('tls') && qr().src !== firstTls);
  button('revokeQrAndHide').click();
  await wait('hide legacy QR', () => !qr());
  await switchTo(direct, false);
  const legacy = button('tlsPair');
  if (
    !legacy.disabled ||
    document.getElementById(legacy.getAttribute('aria-describedby'))?.textContent !==
      t('settings.devices.tlsEnableDirect')
  )
    throw Error('Missing legacy pairing guidance when Direct is off');
  if (find('.multi-device-root')) throw Error('Hub alone cannot offer a Direct certificate');
  if ((await deviceClient.directAccessStatus()).hub.state !== 'connected')
    throw Error('Stopping Direct disrupted Hub');
  await switchTo(hub, false);
}
// This QR opens the public certificate on the selected listener, independently of any invitation.
const rootSection = () => find('.multi-device-root');
const rootImage = () => find('.multi-device-root img');
const formats = await window.BarcodeDetector?.getSupportedFormats();
const detector = formats?.includes('qr_code')
  ? new BarcodeDetector({ formats: ['qr_code'] })
  : null;
async function checkRootCode(endpoint, path, previous) {
  const image = await wait('certificate QR', () => {
    const current = rootImage();
    return current?.naturalWidth && current.src !== previous && current;
  });
  const expected = endpoint + path;
  if (!rootSection().textContent.includes(expected)) throw Error('Incorrect certificate URL');
  if (detector) {
    const codes = await detector.detect(image);
    if (codes.length !== 1 || codes[0].rawValue !== expected)
      throw Error('Incorrect certificate QR payload');
  }
  // Verify the copy action without changing the developer's system clipboard.
  let copied;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (value) => {
        copied = value;
      },
    },
  });
  try {
    button('root.copy').click();
    await wait('certificate download link copied', () => copied === expected);
  } finally {
    delete navigator.clipboard;
  }
  return image.src;
}

await deviceClient.updateDirectAccess({ customEndpoints: ['https://direct.example'] });
for (const lang of ['zh-CN', 'en']) {
  await saveDesktopLanguage(lang);
  root.render(<MultiDeviceAccessSettings key={'certificate-' + lang} session={status.session} />);
  await wait(
    'certificate test controls',
    () => direct() && !toggle(direct).disabled && button('saveName'),
  );
  if (rootSection()) throw Error('Certificate offered while Direct is off');
  await switchTo(direct, true);
  const current = await deviceClient.directAccessStatus();
  const ca = current.selfSignedRoot;
  const section = await wait('root certificate section', rootSection);
  if (
    !ca ||
    section.open ||
    rootImage() ||
    section.querySelector('summary').textContent !== t('settings.devices.root.install')
  )
    throw Error('Expected a separate collapsed certificate section');
  section.querySelector('summary').click();
  const first = await checkRootCode(current.customEndpoints[0], ca.downloadPath);
  if (!section.textContent.includes(ca.name) || !section.textContent.includes(ca.fingerprintSha256))
    throw Error('Missing certificate identity');

  const original = rootImage();
  const tabs = section.querySelectorAll('[role=tab]');
  const shared = section.querySelector('.multi-device-root-content > p');
  if (
    tabs.length !== 2 ||
    !shared.textContent.includes(t('settings.devices.root.scan')) ||
    /iPhone|Safari|Android/.test(shared.textContent)
  )
    throw Error('Certificate download guidance must be platform-neutral');

  async function checkGuide(platform) {
    const panel = await wait(platform + ' instructions', () => {
      const active = section.querySelector('[role=tab][aria-selected=true]');
      return (
        active?.textContent.trim() === t('settings.devices.platform.' + platform) &&
        section.querySelector('[role=tabpanel]:not([hidden])')
      );
    });
    const ios = platform === 'ios';
    const keys = ios
      ? ['ios.download', 'verify', 'trust', 'pair']
      : [
          'android.pair',
          'android.browser',
          'android.download',
          'android.verify',
          'android.install',
        ];
    if (
      keys.some((key) => !panel.textContent.includes(t('settings.devices.root.' + key))) ||
      (ios ? /Android|\.cer\b/ : /iPhone|Safari|VPN/).test(panel.textContent)
    )
      throw Error('Mixed or missing certificate instructions');
    if (
      !ios &&
      (panel.querySelector('p')?.textContent !== t('settings.devices.root.android.pair') ||
        panel.querySelector('ol')?.textContent.includes(t('settings.devices.root.android.pair')) ||
        panel.querySelector('ol li')?.textContent !== t('settings.devices.root.android.download'))
    )
      throw Error('App pairing must be separate from optional browser installation');
    if (section.scrollWidth > section.clientWidth)
      throw Error('Certificate instructions overflow the available width');
    if (
      rootImage() !== original ||
      rootImage().src !== first ||
      section.querySelectorAll('img').length !== 1 ||
      section.querySelector('code')?.textContent !== ca.fingerprintSha256
    )
      throw Error('Changing instructions changed the certificate QR or fingerprint');
  }
  await checkGuide('ios');
  tabs[1].click();
  await checkGuide('android');
  await checkRootCode(current.customEndpoints[0], ca.downloadPath);
  tabs[0].click();
  await checkGuide('ios');
  // Repeat the round trip by keyboard at a narrow settings width.
  section.style.maxWidth = '320px';
  tabs[0].focus();
  tabs[0].dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
  );
  await checkGuide('android');
  tabs[1].dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }),
  );
  await checkGuide('ios');
  section.style.removeProperty('max-width');

  const select = find('.multi-device-target [role=combobox]');
  select.focus();
  select.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
  );
  const local = current.discoveredEndpoints[0];
  const option = await wait('local endpoint', () =>
    Array.from(document.querySelectorAll('[role=option]')).find((item) =>
      item.textContent.includes(local),
    ),
  );
  option.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  );
  await checkRootCode(local, ca.downloadPath, first);
  if (!section.open || find('.multi-device-qr-panel'))
    throw Error('Certificate QR affected pairing');
  section.querySelector('summary').click();
  await wait('certificate hidden', () => !rootImage());
  await switchTo(direct, false);
  if (rootSection()) throw Error('Stale certificate after stopping Direct');
}

// Exercise all three device status responses after the live pairing checks.
const listDevices = deviceClient.listDevices;
const grant = { platform: 'ios', grantSource: 'pairing', lastSeenAt: new Date().toISOString() };
try {
  deviceClient.listDevices = async () => ({
    items: [
      {
        ...grant,
        deviceId: 'one',
        deviceName: 'Phone',
        alias: 'Work',
        deviceModel: 'Model A',
        online: true,
      },
      { ...grant, deviceId: 'two', deviceName: 'Tablet', online: false },
      { ...grant, deviceId: 'three', deviceName: 'Other', grantSource: 'password' },
    ],
  });
  for (const lang of ['zh-CN', 'en']) {
    await saveDesktopLanguage(lang);
    root.render(<MultiDeviceAccessSettings key={'devices-' + lang} session={status.session} />);
    await wait('localized device status', () =>
      find(`.multi-device-row [aria-label="${t('settings.devices.online')}"]`),
    );
    const names = Array.from(document.querySelectorAll('.multi-device-row .settings-form-label'));
    if (names.map((name) => name.textContent).join('|') !== 'Work · Model A|Tablet|Other')
      throw Error('Unexpected device name or visible status text');
    const metadata = Array.from(
      document.querySelectorAll('.multi-device-row .settings-form-description'),
      (element) => element.textContent,
    );
    const paired = lang === 'zh-CN' ? 'iOS · 最近活跃 刚刚' : 'iOS · Last active just now';
    const password =
      lang === 'zh-CN'
        ? 'iOS · 密码登录 · 最近活跃 刚刚'
        : 'iOS · Password login · Last active just now';
    if (metadata[0] !== paired || metadata[1] !== paired || metadata[2] !== password)
      throw Error('Unexpected device login label or separator');
    for (const [index, key] of ['online', 'offline'].entries()) {
      const label = t('settings.devices.' + key);
      const dot = names[index].querySelector('[role=img]');
      if (
        dot?.getAttribute('aria-label') !== label ||
        dot.dataset.uiTooltip !== label ||
        !dot.offsetWidth
      )
        throw Error('Missing device status indicator or tooltip');
    }
    if (names[2].querySelector('[role=img]')) throw Error('Unknown device status displayed');
  }
} finally {
  deviceClient.listDevices = listDevices;
}
await fetch('/done');
