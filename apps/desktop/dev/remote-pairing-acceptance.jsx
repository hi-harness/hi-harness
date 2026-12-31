import { DesktopToastLayer } from '../src/renderer/ui/result-toast.tsx';
import { createRoot } from 'react-dom/client';
import { accountRequest, rememberIdentity } from '../src/renderer/host/account-client.ts';
import { deviceClient } from '../src/renderer/host/chat-client.ts';
import { MultiDeviceAccessSettings } from '../src/renderer/pages/settings/multi-device-access.tsx';
import { HubSettingsForm } from '../src/renderer/pages/settings/multi-device-forms.tsx';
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
function iconAction(key, container = document) {
  const label = t('settings.devices.' + key);
  const action = container.querySelector(`button[aria-label="${label}"]`);
  if (
    !action?.querySelector('svg') ||
    action.textContent.trim() ||
    action.dataset.uiTooltip !== label
  )
    throw Error('Missing localized icon action: ' + key);
  return action;
}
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
const direct = () => find('.multi-device-channel');
const hub = () => document.querySelectorAll('.multi-device-channel')[1];
const toggle = (section) => section().querySelector('[role=switch]');
const config = (section) => section().querySelector('.multi-device-configure');
const qr = () => find('.multi-device-qr-frame img');
const panel = () => find('dialog[open]');
const hubAdvanced = () => find('dialog details.multi-device-advanced');
function checkRelaySwitch(expected, locked = false) {
  const control = toggle(panel);
  const hint = t(locked ? 'settings.devices.forceRelayLocked' : 'settings.devices.forceRelayHint');
  if (
    control?.getAttribute('aria-checked') !== String(expected) ||
    control.disabled !== locked ||
    control.getAttribute('aria-label') !== t('settings.devices.forceRelay') ||
    document.getElementById(control.getAttribute('aria-describedby'))?.textContent !== hint
  )
    throw Error('Incorrect Hub relay preference or guidance');
}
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
async function closeDialog() {
  panel().querySelector('header .icon-button').click();
  await wait('closed dialog', () => !panel());
}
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
    'localized overview',
    () =>
      hub() && button('add') && direct().textContent.includes(t('settings.devices.encryptedPair')),
  );
  const page = find('.multi-device-access');
  if (
    panel() ||
    find('input[name=hostToken],input[name=keyFile],input[name=serviceName],.multi-device-root') ||
    !page.querySelector(
      '.multi-device-host + .settings-field-group + .mobile-reminder-card + .settings-field-group .ui-empty-state',
    ) ||
    page.querySelectorAll('button.primary').length !== 1
  )
    throw Error('Unexpected settings overview');
  if (!button('add').disabled || !page.textContent.includes(t('settings.devices.noneReady')))
    throw Error('Missing disabled state or connection guidance');
  for (const channel of [direct, hub, () => find('.mobile-reminder-card')]) {
    if (
      toggle(channel).getBoundingClientRect().right > config(channel).getBoundingClientRect().left
    )
      throw Error('The channel switch must appear to the left of Configure');
  }
  button('add').click();
  await delay(30);
  if (panel()) throw Error('No connection is ready for pairing');

  if (lang === 'zh-CN') {
    if (!toggle(hub).disabled) throw Error('Unconfigured Hub can be switched on');
    find('.multi-device-name').click();
    await wait('edit service name', () => button('saveName'));
    field('serviceName', '家里 Mac');
    button('saveName').click();
    await wait(
      'service name save',
      () => !panel() && find('.multi-device-name').textContent.includes('家里 Mac'),
    );
    await switchTo(direct, true);
    if (button('add').disabled) throw Error('Ready Direct did not enable pairing');
    button('add').click();
    await wait('Direct code', () => visibleCode('direct-e2ee'));
    if ((await deviceClient.directAccessStatus()).hub.enabled)
      throw Error('Direct also enabled Hub');
    find('.multi-device-segments button:last-child').click();
    await wait('Hub guidance', () => button('configureNow') && !qr());
    button('configureNow').click();
    await wait(
      'Hub setup',
      () => find('input[name=hostToken][type=password]') && button('saveAndEnable'),
    );
    field('relayUrl', __TEST_RELAY__.url);
    field('hostToken', __TEST_RELAY__.token);
    checkRelaySwitch(false);
    await switchTo(panel, true);
    button('saveAndEnable').click();
    await wait(
      'Hub saved and paired in one step',
      () => toggle(hub).getAttribute('aria-checked') === 'true' && visibleCode('hub'),
    );
    await closeDialog();
    config(hub).click();
    const input = await wait('saved Hub setup', () => find('input[name=hostToken]'));
    if (input.value || input.placeholder !== t('settings.devices.tokenSaved'))
      throw Error('Host Token was echoed');
    checkRelaySwitch(true);
    await switchTo(panel, false);
    await closeDialog();
  }
  if (!find('.multi-device-name').textContent.includes('家里 Mac'))
    throw Error('Lost service name');
  config(direct).click();
  await wait(
    'Direct configuration',
    () => find('dialog.multi-device-direct [name=host]') && find('[name=port]').value === '0',
  );
  await closeDialog();
  await switchTo(direct, true);
  await switchTo(hub, true);
  config(hub).click();
  await wait('Hub relay preference', () => find('input[name=hostToken]'));
  const forceRelay = lang === 'en';
  checkRelaySwitch(!forceRelay);
  const details = hubAdvanced();
  const stunHost = find('[name=stunHost]');
  const stunPort = find('[name=stunPort]');
  if (
    !details ||
    details.open ||
    stunHost.checkVisibility() ||
    details.querySelector('summary').textContent !== t('settings.devices.hubAdvanced')
  )
    throw Error('Hub discovery controls must start collapsed');
  details.querySelector('summary').click();
  const cloudflare = toggle(hubAdvanced);
  if (
    !cloudflare?.checkVisibility() ||
    cloudflare.disabled !== !forceRelay ||
    cloudflare.getAttribute('aria-checked') !== 'false' ||
    cloudflare.getAttribute('aria-label') !== t('settings.devices.cloudflareStun') ||
    document.getElementById(cloudflare.getAttribute('aria-describedby'))?.textContent !==
      t('settings.devices.cloudflareStunHint')
  )
    throw Error('Incorrect Cloudflare STUN default or privacy guidance');
  if (
    !stunHost.checkVisibility() ||
    !stunPort.checkVisibility() ||
    stunHost.disabled !== !forceRelay ||
    stunPort.disabled !== !forceRelay ||
    stunHost.placeholder !== t('settings.devices.stunAutoHost') ||
    stunPort.placeholder !== t('settings.devices.stunAutoPort') ||
    !stunHost.labels[0].textContent.includes(t('settings.devices.stunHost')) ||
    !stunPort.labels[0].textContent.includes(t('settings.devices.stunPort'))
  )
    throw Error('Invalid localized Hub discovery controls');
  await switchTo(panel, false);
  if (stunHost.value || stunPort.value) throw Error('Expected automatic discovery');
  await switchTo(hubAdvanced, true);
  field('stunHost', 'localhost');
  field('stunPort', '65536');
  if (stunPort.checkValidity()) throw Error('Accepted an invalid UDP port');
  field('stunPort', '4500');
  button('saveHub').click();
  await wait('Hub discovery saved', () => !panel());
  const custom = (await deviceClient.directAccessStatus()).hub.advanced;
  if (custom.stun.host !== 'localhost' || custom.stun.port !== 4500 || !custom.cloudflareStun)
    throw Error('Hub discovery settings not saved');
  config(hub).click();
  await wait(
    'Hub discovery reopened',
    () =>
      find('[name=stunHost]')?.value === 'localhost' && find('[name=stunPort]').value === '4500',
  );
  find('dialog .multi-device-advanced summary').click();
  if (toggle(hubAdvanced).getAttribute('aria-checked') !== 'true')
    throw Error('Cloudflare STUN preference was lost');
  await switchTo(hubAdvanced, false);
  field('stunHost', '');
  field('stunPort', '');
  button('saveHub').click();
  await wait('automatic Hub discovery restored', () => !panel());
  const restored = (await deviceClient.directAccessStatus()).hub.advanced;
  if (restored.stun || restored.cloudflareStun !== false)
    throw Error('Hub discovery override not cleared');
  config(hub).click();
  await wait('Hub settings after reset', () => find('input[name=hostToken]'));
  await switchTo(panel, forceRelay);
  button('saveHub').click();
  await wait('Hub preference saved', () => !panel());
  const saved = (await deviceClient.directAccessStatus()).hub;
  if (saved.forceRelay !== forceRelay || !saved.enabled || !saved.tokenConfigured)
    throw Error('Hub preference was not saved independently of its credentials and enablement');
  await wait('hub connected', () =>
    hub().textContent.includes(t('settings.devices.hub.connected')),
  );
  for (const transport of ['hub', 'direct-e2ee']) {
    button('add').click();
    await wait('default to ready Direct', () => visibleCode('direct-e2ee'));
    if (transport === 'hub') find('.multi-device-segments button:last-child').click();
    const first = await wait('built-in QR', () => visibleCode(transport));
    if (find('.multi-device-root') || find('.multi-device-access .multi-device-qr-panel'))
      throw Error('Inline or duplicate QR');
    if (find('.multi-device-qr-panel').querySelectorAll('button').length !== 3)
      throw Error('Pairing panel should only offer copy, refresh and revoke');
    iconAction('refreshQr').click();
    await wait('refreshed QR', () => visibleCode(transport) && qr().src !== first);
    iconAction('revokeQrAndHide').click();
    await wait('hide QR', () => !qr() && !panel());
  }
  button('add').click();
  await wait('Direct before TLS', () => visibleCode('direct-e2ee'));
  button('tlsPair').click();
  const firstTls = await wait('legacy QR', () => visibleCode('tls'));
  if (!button('backToDirect') || find('.multi-device-root'))
    throw Error('Legacy pairing context missing');
  iconAction('refreshQr').click();
  await wait('replacement legacy code', () => visibleCode('tls') && qr().src !== firstTls);
  button('backToDirect').click();
  await wait('return to Direct', () => visibleCode('direct-e2ee'));
  iconAction('revokeQrAndHide').click();
  await wait('hide Direct', () => !panel());
  await switchTo(direct, false);
  if ((await deviceClient.directAccessStatus()).hub.state !== 'connected')
    throw Error('Stopping Direct disrupted Hub');
  button('add').click();
  await wait('default to only ready Hub', () => visibleCode('hub'));
  find('.multi-device-segments button:first-child').click();
  await wait('Direct unavailable', () => button('enableDirect') && !qr() && !button('tlsPair'));
  button('enableDirect').click();
  await wait('enable Direct while Hub is ready', () => visibleCode('direct-e2ee'));
  await closeDialog();
  await switchTo(direct, false);
  config(direct).click();
  await wait('disabled Direct config', () => find('[name=host]'));
  if (find('.multi-device-root')) throw Error('Hub alone cannot offer a Direct certificate');
  await closeDialog();
  await switchTo(hub, false);
  if (!button('add').disabled) throw Error('Disabling the last channel left pairing enabled');
  config(hub).click();
  await wait('disabled Hub configuration', () => find('input[name=hostToken]'));
  checkRelaySwitch(forceRelay);
  await closeDialog();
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
    () => direct() && !toggle(direct).disabled && button('add'),
  );
  if (rootSection()) throw Error('Certificate offered while Direct is off');
  await switchTo(direct, true);
  const current = await deviceClient.directAccessStatus();
  config(direct).click();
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
  await closeDialog();
  button('add').click();
  const prior = await wait('multi-address QR', () => visibleCode('direct-e2ee'));
  if (rootSection()) throw Error('Certificate visible during pairing');
  const picker = find('.multi-device-target [role=combobox]');
  picker.focus();
  picker.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
  );
  const other = await wait('custom endpoint', () =>
    Array.from(document.querySelectorAll('[role=option]')).find((el) =>
      el.textContent.includes(current.customEndpoints[0]),
    ),
  );
  other.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  );
  await wait(
    'new QR after selecting endpoint',
    () => visibleCode('direct-e2ee') && qr().src !== prior,
  );
  await closeDialog();
  await switchTo(direct, false);
  if (rootSection()) throw Error('Stale certificate after stopping Direct');
}

// Exercise all three device status responses after the live pairing checks.
const { listDevices, pushSettings, revokeDevice } = deviceClient;
const grant = { platform: 'ios', grantSource: 'pairing', lastSeenAt: new Date().toISOString() };
const registered = { ...grant, mobilePushRegistered: true, mobileReminderKinds: ['speak', 'todo'] };
try {
  deviceClient.listDevices = async () => ({
    items: [
      {
        ...registered,
        deviceId: 'one',
        deviceName: 'Phone',
        alias: 'Work',
        deviceModel: 'iPhone19,2',
        online: true,
      },
      {
        ...registered,
        deviceId: 'two',
        deviceName: 'iPad17,3',
        deviceModel: 'iPad17,3',
        online: false,
      },
      { ...grant, deviceId: 'three', deviceName: 'Other', grantSource: 'password' },
    ],
  });
  deviceClient.pushSettings = async () => ({
    deliveryEnabled: true,
    settings: {
      enabled: true,
      deviceIds: ['one', 'three'],
      speak: 'normal',
      progress: 'normal',
      todo: 'normal',
      delaySeconds: 15,
    },
  });
  for (const lang of ['zh-CN', 'en']) {
    await saveDesktopLanguage(lang);
    root.render(
      <>
        <MultiDeviceAccessSettings key={'devices-' + lang} session={status.session} />
        <DesktopToastLayer />
      </>,
    );
    await wait('localized device status', () =>
      find(`.multi-device-row [aria-label="${t('settings.devices.online')}"]`),
    );
    await wait('phone selection', () => find('.multi-device-row .mobile-reminder-bell'));
    const rows = Array.from(document.querySelectorAll('.multi-device-row'));
    const names = rows.map((row) => row.querySelector('.settings-form-label'));
    if (
      names.map((name) => name.textContent).join('|') !==
      'Work · iPhone 18 Pro|iPad Pro 13″ (M5)|Other'
    )
      throw Error('Unexpected device name or visible status text');
    const paired = lang === 'zh-CN' ? 'iOS · 最近活跃 刚刚' : 'iOS · Last active just now';
    const password =
      lang === 'zh-CN'
        ? 'iOS · 密码登录 · 最近活跃 刚刚'
        : 'iOS · Password login · Last active just now';
    const preferences =
      lang === 'zh-CN'
        ? [
            '手机已开启 · 主动提醒消息、新的待办',
            '已关闭此设备的推送通知',
            '已配对，等待 iPhone 上报推送地址',
          ]
        : [
            'Enabled on phone · Proactive reminders, New to-dos',
            'Push notifications are off for this device.',
            'Paired. Waiting for the iPhone to send its push address.',
          ];
    for (const [index, row] of rows.entries()) {
      const bell = row.querySelector('.mobile-reminder-bell');
      if (bell?.getAttribute('aria-pressed') !== String(index !== 1))
        throw Error(`Unexpected phone selection (${lang}, row ${index})`);
      const description = row.querySelector('.settings-form-description').cloneNode(true);
      const preference = description.querySelector('.mobile-reminder-preferences');
      if (preference?.textContent !== preferences[index])
        throw Error(`Unexpected phone preferences (${lang}, row ${index})`);
      preference.remove();
      if (description.textContent !== (index === 2 ? password : paired))
        throw Error(`Unexpected device login label or separator (${lang}, row ${index})`);
    }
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

    for (const [index, row] of document.querySelectorAll('.multi-device-row').entries()) {
      iconAction('revoke', row);
      if (index < 2) iconAction('rename', row);
      if (row.querySelectorAll('button').length !== (index < 2 ? 3 : 2))
        throw Error('Incorrect device actions');
    }
  }

  // The browser fallback was used above. With a native bridge, cancellation must be final.
  await switchTo(direct, true);
  let accepted = false;
  const requests = [];
  const native = {
    messageHandlers: {
      hh: {
        async postMessage(message) {
          requests.push(message.method);
          return message.method === 'authorizeDeviceAccess' && accepted;
        },
      },
    },
  };
  window.webkit = native;
  try {
    for (const control of [
      button('add'),
      toggle(direct),
      toggle(hub),
      config(direct),
      config(hub),
    ]) {
      const count = requests.length;
      control.click();
      await wait('system authentication', () => requests.length > count);
      await delay(30);
      if (panel() || requests.length !== count + 1 || requests.at(-1) !== 'authorizeDeviceAccess')
        throw Error('Cancelled action continued');
    }
    accepted = true;
    config(hub).click();
    await wait('authorized configuration', () => find('input[name=hostToken]'));
    accepted = false;
    const count = requests.length;
    button('saveHub').click();
    await wait('authorize save', () => requests.length > count);
    if (requests.at(-1) !== 'authorizeDeviceAccess')
      throw Error('Configuration change skipped authentication');
    window.dispatchEvent(new Event('hh-device-access-locked'));
    await wait('lock hides configuration', () => !panel());
    accepted = true;
    button('add').click();
    // Use the real browser transport for ticket issuance after the authorization request.
    delete window.webkit;
    await wait('authorized pairing', () => visibleCode('direct-e2ee'));
    window.webkit = native;
    window.dispatchEvent(new Event('hh-device-access-locked'));
    await wait('lock hides pairing', () => !panel());
    accepted = false;
    const prior = requests.length;
    iconAction('rename', document.querySelectorAll('.multi-device-row')[1]).click();
    await wait('rename without unlock', () => find('[name=alias]')?.value === 'iPad Pro 13″ (M5)');
    await closeDialog();
    deviceClient.revokeDevice = async (id) => ({ revoked: id === 'one' });
    iconAction('revoke').click();
    await wait(
      'revoke by alias',
      () => panel()?.textContent.includes('Work') && button('revokeConfirmAction'),
    );
    if (!button('revokeConfirmAction').classList.contains('button--danger'))
      throw Error('Non-destructive confirmation');
    button('revokeConfirmAction').click();
    await wait('alias in feedback', () =>
      document.body.textContent.includes(t('settings.devices.revokedToast', { name: 'Work' })),
    );
    if (requests.length !== prior) throw Error('Device management required an unlock');
  } finally {
    delete window.webkit;
  }

  deviceClient.listDevices = async () => {
    throw Error('unavailable');
  };
  root.render(<MultiDeviceAccessSettings key="failure" session={status.session} />);
  const retry = await wait('visible retry', () =>
    find('.multi-device-load-error .ui-empty-state__content button'),
  );
  const rows = [{ ...grant, deviceId: 'old', deviceName: 'Old' }];
  deviceClient.listDevices = async () => ({ items: [...rows] });
  retry.click();
  await wait('loaded after retry', () => find('.multi-device-row'));
  await switchTo(direct, true);
  button('add').click();
  await wait('ready ticket', () => visibleCode('direct-e2ee'));
  rows.push({ ...grant, deviceId: 'password', deviceName: 'Browser', grantSource: 'password' });
  await wait('password device', () => document.querySelectorAll('.multi-device-row').length === 2);
  if (!visibleCode('direct-e2ee')) throw Error('Password login consumed pairing UI');
  rows.push({ ...grant, deviceId: 'new', deviceName: 'iPhone19,2' });
  await wait('successful exchange', () =>
    find('.multi-device-success')?.textContent.includes('iPhone 18 Pro'),
  );
  if (qr() || find('.multi-device-countdown') || button('copyPairingUri'))
    throw Error('Obsolete pairing ticket visible');
  button('done').click();
  await wait('back to device list', () => !panel());
} finally {
  deviceClient.revokeDevice = revokeDevice;
  deviceClient.listDevices = listDevices;
  deviceClient.pushSettings = pushSettings;
}
// Old Runtimes reject unknown fields. Deployment policy must not become a local preference.
for (const lang of ['zh-CN', 'en']) {
  await saveDesktopLanguage(lang);
  for (const locked of [false, true]) {
    let update;
    root.render(
      <HubSettingsForm
        key={lang + locked}
        hub={{
          relayUrl: 'https://hub.example.com',
          tokenConfigured: true,
          ...(locked ? { forceRelay: true, forceRelayLocked: true } : {}),
        }}
        save={async (input) => {
          update = input;
          return true;
        }}
        onClose={() => root.render(null)}
      />,
    );
    await wait('Hub compatibility form', () => button('saveHub'));
    if (locked) checkRelaySwitch(true, true);
    else if (toggle(panel)) throw Error('Legacy Runtime offered an unsupported Hub preference');
    button('saveHub').click();
    await wait('Hub compatibility save', () => update);
    if ('forceRelay' in update || 'advanced' in update || find('[name=stunHost]'))
      throw Error('Saved an unavailable Hub preference');
    await closeDialog();
  }
  let request;
  root.render(
    <HubSettingsForm
      key={lang + '-auto'}
      hub={{ relayUrl: '', tokenConfigured: false, forceRelay: false, advanced: {} }}
      save={async (input) => {
        request = input;
        return true;
      }}
      onClose={() => root.render(null)}
    />,
  );
  await wait('Hub defaults', () => button('saveAndEnable'));
  if (toggle(hubAdvanced)) throw Error('Offered Cloudflare STUN to an older Runtime');
  field('relayUrl', 'hub.example.com:8443');
  field('hostToken', 'fixture');
  button('saveAndEnable').click();
  await wait('bare Hub domain', () => request);
  if (
    request.relayUrl !== 'https://hub.example.com:8443' ||
    'advanced' in request ||
    'forceRelay' in request
  )
    throw Error('Default Hub setup should only submit legacy fields');
  await closeDialog();
}
await fetch('/done');
