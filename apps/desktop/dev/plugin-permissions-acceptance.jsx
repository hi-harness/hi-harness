import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { initializeLanguage, t } from '../src/renderer/i18n/locale.js';
import { PluginsPanel } from '../src/renderer/pages/plugins/plugins.js';

async function click(key, container = document) {
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent === t(key));
  if (!button || button.disabled) throw new Error('Unavailable button: ' + key);
  await act(async () => button.click());
}

async function verify(language, nativeBridge) {
  window.__hhDesktopLanguage = language;
  localStorage.setItem('hh.desktop.language', language);
  initializeLanguage();
  const name = '@fixture/sample';
  const requiredPermissions = ['hooks:listen', 'storage:intercept:events'];
  const posts = [];
  let installed;
  window.fetch = async (url, options) => {
    if (url === '/hh-api/v1/plugins') return Response.json({ items: [] });
    if (url === '/hh-api/v1/plugins/catalog')
      return Response.json(
        installed
          ? [
              {
                manifest: { id: 'sample', kind: 'extension', version: installed },
                removable: true,
                packageName: name,
              },
            ]
          : [],
      );
    const body = JSON.parse(options.body);
    posts.push(body);
    if (url === '/hh-api/v1/plugins/install') {
      if (!body.reviewPermissions) throw new Error('Missing permission review');
      if (!body.allow)
        return Response.json({ state: 'approval_required', version: '1.0.0', requiredPermissions });
      if (body.spec !== name + '@1.0.0')
        throw new Error('Install grant did not pin the reviewed version');
      installed = '1.0.0';
      return Response.json({ name, version: installed, pluginId: 'sample', state: 'enabled' });
    }
    if (url === '/hh-api/v1/plugins/update' && body.name === name) {
      const update = {
        name,
        currentVersion: installed,
        latestVersion: '2.0.0',
        pluginId: 'sample',
      };
      if (!body.allow)
        return Response.json([
          { ...update, status: 'failed', error: 'approval_required', requiredPermissions },
        ]);
      if (body.version !== update.latestVersion)
        throw new Error('Update grant did not pin the reviewed version');
      installed = body.version;
      return Response.json([{ ...update, status: 'updated' }]);
    }
    throw new Error('Unexpected request: ' + url);
  };
  if (nativeBridge) {
    window.webkit = {
      messageHandlers: {
        hh: {
          async postMessage({ method, path, body }) {
            if (method !== 'chatRequest') throw new Error('Unexpected bridge method: ' + method);
            return (await window.fetch('/hh-api' + path, { body: JSON.stringify(body) })).json();
          },
        },
      },
    };
  }
  const root = createRoot(document.querySelector('#root'));
  async function requestInstall() {
    await click('plugins.install');
    const input = document.querySelector('dialog input');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, name);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('plugins.installSubmit', document.querySelector('dialog'));
  }
  function review(version) {
    const dialog = document.querySelector('dialog[open]');
    if (
      !dialog?.textContent.includes(name + '@' + version) ||
      !dialog.textContent.includes(t('plugins.trustedCode')) ||
      JSON.stringify([...dialog.querySelectorAll('li')].map((li) => li.textContent)) !==
        JSON.stringify(requiredPermissions)
    )
      throw new Error('Review did not identify the exact package and requested permissions');
    return dialog;
  }
  try {
    await act(async () => root.render(<PluginsPanel onConnections={() => {}} />));
    for (const operation of ['install', 'update']) {
      const request = operation === 'install' ? requestInstall : () => click('plugins.update');
      const version = operation === 'install' ? '1.0.0' : '2.0.0';
      await request();
      const before = posts.length;
      if (posts.at(-1).allow) throw new Error('Request granted permissions before confirmation');
      await click('desktop.action.cancel', review(version));
      if (document.querySelector('dialog[open]') || posts.length !== before)
        throw new Error('Cancel should dismiss the dialog without retrying');
      await request();
      await click(
        operation === 'install' ? 'plugins.installGrantSubmit' : 'plugins.updateGrantSubmit',
        review(version),
      );
      if (
        installed !== version ||
        posts.length !== before + 2 ||
        JSON.stringify(posts.at(-1).allow) !== JSON.stringify(requiredPermissions) ||
        document.querySelector('dialog[open]')
      )
        throw new Error('Confirmation should apply the displayed permissions exactly once');
    }
  } finally {
    await act(async () => root.unmount());
    if (nativeBridge) delete window.webkit;
  }
}

window.IS_REACT_ACT_ENVIRONMENT = true;
for (const language of ['zh-CN', 'en']) {
  await verify(language, false);
  await verify(language, true);
}
document.documentElement.dataset.verification = 'passed';
