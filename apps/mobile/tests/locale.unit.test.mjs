import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestStorage } from './connection-fixtures.mjs';

test('mobile language follows the first preferred language unless explicitly set', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  installTestStorage(t, db);
  let languages = ['zh-Hans-CN', 'en-US'];
  let change;
  globalThis.mobileLanguageSettings = {
    get: (key) => (key === 'AppleLanguages' ? languages : 'en_US'),
    watchKeys(keys, callback) {
      if (keys.includes('AppleLanguages')) change = callback;
      return 1;
    },
    clearWatch() {
      change = undefined;
    },
  };
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (id !== 'react-native') return next(id, context);
      const source =
        "export const Platform={OS:'ios'}, Settings=globalThis.mobileLanguageSettings, AppState={}";
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = { HTMLIFrameElement: class {}, document: {} };
  const root = createRoot({
    nodeType: 1,
    tagName: 'DIV',
    addEventListener() {},
    ownerDocument: { addEventListener() {} },
  });
  t.after(async () => {
    await act(async () => root.unmount());
    hooks.deregister();
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    delete globalThis.mobileLanguageSettings;
  });

  const { LocaleProvider, useLocale } = await import('../dist/i18n/locale.js');
  let locale;
  function Probe() {
    locale = useLocale();
    return null;
  }
  const launch = async () => {
    await act(async () => root.render(null));
    assert.equal(change, undefined);
    await act(async () => root.render(createElement(LocaleProvider, null, createElement(Probe))));
  };
  const choose = (value) => act(async () => locale.setLanguage(value));
  const system = async (...next) => {
    languages = next;
    await act(async () => change());
  };

  await launch();
  assert.equal(locale.languagePreference, 'system');
  assert.equal(locale.t('settings.langSystem'), '跟随系统');
  await system('fr-FR', 'zh-CN');
  assert.equal(locale.language, 'en');

  // An explicit choice can match the current language and still turn off automatic changes.
  await choose('en');
  assert.equal(locale.languagePreference, 'en');
  await system('zh-Hant-HK');
  await launch();
  assert.equal(locale.language, 'en');
  await choose('zh-CN');
  await system('en-US');
  await launch();
  assert.equal(locale.language, 'zh-CN');

  await choose('system');
  assert.equal(locale.t('settings.langSystem'), 'Follow System');
  await launch();
  assert.equal(locale.languagePreference, 'system');
  await system('zh_CN');
  assert.equal(locale.language, 'zh-CN');
});
