import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { initializeLanguage } from '../src/renderer/i18n/locale.js';
import { EgoLiteInstall } from '../src/renderer/pages/harnesses/ego-lite-install.js';
import { SettingsDetailContext } from '../src/renderer/ui/components.js';

function Settings() {
  const [host, setHost] = useState(null);
  return (
    <SettingsDetailContext.Provider value={{ host, closeSettings() {} }}>
      <div className="settings-content">
        <EgoLiteInstall inGeneralSettings />
      </div>
      <div ref={setHost} />
    </SettingsDetailContext.Provider>
  );
}

async function verify(language, labels) {
  let state = { state: 'notInstalled' };
  let finishInstall;
  let opens = 0;
  window.webkit = {
    messageHandlers: {
      hh: {
        async postMessage({ method }) {
          if (method === 'egoLiteInstall') {
            state = { state: 'installing', phase: 'downloading', percent: 9 };
            return new Promise((resolve) => {
              finishInstall = () => {
                state = { state: 'needsSetup' };
                resolve(state);
              };
            });
          }
          if (method === 'egoLiteOpen') opens++;
          return state;
        },
      },
    },
  };

  // The native bridge reads the language injected by the desktop host.
  window.__hhDesktopLanguage = language;
  initializeLanguage();

  const container = document.querySelector('#root');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Settings />));
    const view = () => container.querySelector('.settings-subpage');
    const progress = () => view()?.querySelector('[role="progressbar"]');
    const require = (condition, message) => {
      if (!condition) throw Error(`${language}: ${message}`);
    };
    const button = (label) => {
      const found = [...container.querySelectorAll('button')].find(
        (candidate) => candidate.textContent === label,
      );
      require(found, `missing button "${label}" (rendered locale ${document.documentElement.lang})`);
      return found;
    };
    const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, 325)));

    await act(async () => button(labels.install).click());
    await tick();
    require(view().querySelectorAll('h2').length === 1, 'drawer repeats the browser title');
    require(progress()?.getAttribute('aria-valuenow') === '9', 'download percent missing');
    require(progress().textContent.includes(labels.downloading), 'download stage missing');
    require(progress().textContent.includes('9%'), 'download percent is not visible');
    require(!view().querySelector('footer'), 'download renders a disabled action');

    state = { state: 'installing', phase: 'installing', percent: null };
    await tick();
    require(progress()?.textContent.includes(labels.installing), 'install stage missing');
    require(!progress().hasAttribute('aria-valuenow'), 'unknown progress must be indeterminate');
    require(!progress().textContent.includes('%'), 'previous download percent leaked into install');
    require(!view().querySelector('footer'), 'installation renders a disabled action');

    await act(async () => finishInstall());
    require(view().textContent.includes(labels.setup), 'setup requirement missing after install');
    await act(async () => button(labels.finish).click());
    await act(async () => window.dispatchEvent(new Event('focus')));
    require(opens === 1 &&
      view().textContent.includes(labels.setup), 'opening alone marks it ready');
    require(!container.querySelector('.settings-list-row .ready'), 'setup row is marked ready');

    state = { state: 'ready' };
    await act(async () => window.dispatchEvent(new Event('focus')));
    require(view().textContent.includes(labels.available), 'ready host was not shown as available');
    require(container.querySelector('.settings-list-row .ready'), 'ready row lacks availability');
  } finally {
    await act(async () => root.unmount());
  }
}

// Exercise both native-host locales with Chrome configured for English.
Object.defineProperty(navigator, 'language', { configurable: true, value: 'en-US' });
await verify('en', {
  install: 'Install',
  downloading: 'Downloading',
  installing: 'Installing',
  setup: 'Installed · Setup required',
  finish: 'Open browser to finish setup',
  available: 'Available',
});
await verify('zh-CN', {
  install: '安装',
  downloading: '正在下载',
  installing: '正在安装',
  setup: '已安装 · 需要设置',
  finish: '打开浏览器完成设置',
  available: '可用',
});
document.body.dataset.verification = 'passed';
