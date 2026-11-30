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

test('legacy and empty preferences use Chinese, while a saved English choice survives initialization', async (context) => {
  const nativeWindow = {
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
    assert.equal(nativeWindow.webkit.messageHandlers.hh.postMessage.mock.callCount(), 0);

    await saveDesktopLanguage('en');
    assert.deepEqual(nativeWindow.webkit.messageHandlers.hh.postMessage.mock.calls[0]?.arguments, [
      { method: 'setDesktopLanguage', locale: 'en' },
    ]);
    assert.equal(preferredDesktopLanguage(), 'en');
    assert.equal(desktopLanguage(), 'zh-CN');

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
