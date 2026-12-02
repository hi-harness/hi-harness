import assert from 'node:assert/strict';
import test from 'node:test';
import { en, zhCN, type MessageKey } from './locale-messages.js';
import {
  desktopAgentName,
  desktopLanguage,
  initializeLanguage,
  preferredDesktopLanguage,
  saveDesktopLanguage,
  t,
} from './locale.js';

const parameters = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();

test('English messages preserve the named parameters of the Chinese messages', () => {
  for (const key of Object.keys(zhCN) as MessageKey[]) {
    assert.deepEqual(parameters(en[key]), parameters(zhCN[key]), key);
  }
});

test('system language supplies the default and saved changes apply immediately', async (context) => {
  const nativeWindow = {
    navigator: { language: 'zh-Hant-TW' },
    __hhDesktopLanguage: undefined as unknown,
    webkit: {
      messageHandlers: {
        hh: { postMessage: context.mock.fn(async (_input: unknown) => null) },
      },
    },
  };
  const documentElement = { lang: '' };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: nativeWindow });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement },
  });
  try {
    for (const value of [undefined, '', 'unsupported']) {
      nativeWindow.__hhDesktopLanguage = value;
      initializeLanguage();
      assert.equal(desktopLanguage(), 'zh-CN');
      assert.equal(preferredDesktopLanguage(), 'zh-CN');
      assert.equal(documentElement.lang, 'zh-CN');
      assert.equal(t('settings.nav.general'), '通用');
      assert.equal(desktopAgentName({ name: 'HH', usesDefaultName: true }), '小嗨');
      assert.equal(desktopAgentName({ name: 'HH' }), 'HH');
    }
    nativeWindow.navigator.language = 'de-DE';
    initializeLanguage();
    assert.equal(desktopLanguage(), 'en');
    nativeWindow.__hhDesktopLanguage = 'zh-CN';
    initializeLanguage();
    assert.equal(desktopLanguage(), 'zh-CN');
    assert.equal(nativeWindow.webkit.messageHandlers.hh.postMessage.mock.callCount(), 0);

    await saveDesktopLanguage('en');
    assert.deepEqual(nativeWindow.webkit.messageHandlers.hh.postMessage.mock.calls[0]?.arguments, [
      { method: 'setDesktopLanguage', locale: 'en' },
    ]);
    assert.equal(preferredDesktopLanguage(), 'en');
    assert.equal(desktopLanguage(), 'en');

    nativeWindow.__hhDesktopLanguage = 'en';
    initializeLanguage();
    assert.equal(documentElement.lang, 'en');
    assert.equal(t('settings.nav.general'), 'General');
    assert.equal(t('settings.accountForm.signInToHh'), 'Sign in to hi bot');
    assert.equal(desktopAgentName({ name: 'HH', usesDefaultName: true }), 'hi bot');
    assert.equal(desktopAgentName({ name: '小嗨' }), '小嗨');
    assert.equal(desktopAgentName({ name: 'HH' }), 'HH');
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  }
});

test('installed Windows loads the host language and saves changes through WebView2', async (context) => {
  const host = Object.assign(new EventTarget(), {
    postMessage(input: { id: string; action: string; value: string }) {
      assert.equal(input.action, 'setDesktopLanguage');
      assert.equal(input.value, 'zh-CN');
      host.dispatchEvent(new MessageEvent('message', { data: { id: input.id, value: null } }));
    },
  });
  const page = Object.assign(new EventTarget(), {
    __hhWindowsHost: true,
    __hhInstalledWindows: true,
    chrome: { webview: host },
  });
  const documentElement = { lang: 'en' };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement } });
  context.after(() => {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  });
  initializeLanguage();
  assert.equal(t('settings.nav.general'), 'General');
  await saveDesktopLanguage('zh-CN');
  assert.equal(preferredDesktopLanguage(), 'zh-CN');
  assert.equal(desktopLanguage(), 'zh-CN');
  documentElement.lang = 'zh-CN';
  initializeLanguage();
  assert.equal(t('settings.nav.general'), '通用');
});
