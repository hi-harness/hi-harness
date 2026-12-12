import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { initializeLanguage, t } from '../src/renderer/i18n/locale.js';
import { PluginsPanel } from '../src/renderer/pages/plugins/plugins.js';
import { DesktopToastLayer } from '../src/renderer/ui/result-toast.js';

function findButton(key, container = document) {
  return [...container.querySelectorAll('button')].find((b) => b.textContent === t(key));
}
async function click(key, container) {
  const button = findButton(key, container);
  if (!button || button.disabled) throw new Error('Unavailable button: ' + key);
  await act(async () => button.click());
}

const privateDetail = 'private fixture detail';
function expectToast(key, params, variant = 'danger') {
  const titles = [
    ...document.querySelectorAll(
      '[data-slot="toast"].toast--' + variant + ':not([data-exiting]) [data-slot="toast-title"]',
    ),
  ].map((el) => el.textContent);
  if (!titles.includes(t(key, params)) || document.body.textContent.includes(privateDetail))
    throw new Error(
      'Expected safe localized feedback for ' + key + ', received ' + titles.join(', '),
    );
}

async function verify(language, nativeBridge) {
  window.__hhDesktopLanguage = language;
  localStorage.setItem('hh.desktop.language', language);
  initializeLanguage();
  const name = '@fixture/sample';
  const requiredPermissions = ['hooks:listen', 'storage:intercept:events'];
  const posts = [];
  let installed;
  let failRefresh = true;
  let failure;
  let loseReply = false;
  let deny = false;
  window.fetch = async (url, options) => {
    if (url === '/hh-api/v1/plugins') return Response.json({ items: [] });
    if (url === '/hh-api/v1/plugins/catalog') {
      if (failRefresh) throw new Error(privateDetail);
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
    }
    const body = JSON.parse(options.body);
    posts.push(body);
    if (url === '/hh-api/v1/plugins/install') {
      if (!body.reviewPermissions) throw new Error('Missing permission review');
      if (deny)
        return Response.json({ error: 'forbidden', message: privateDetail }, { status: 403 });
      if (failure) return Response.json({ state: 'failed', ...failure, message: privateDetail });
      if (!body.allow)
        return Response.json({ state: 'approval_required', version: '1.0.0', requiredPermissions });
      if (body.spec !== name + '@1.0.0')
        throw new Error('Install grant did not pin the reviewed version');
      installed = '1.0.0';
      if (loseReply) throw new Error(privateDetail);
      return Response.json({ name, version: installed, pluginId: 'sample', state: 'enabled' });
    }
    if (url === '/hh-api/v1/plugins/uninstall') {
      const version = installed;
      installed = undefined;
      return Response.json({
        name,
        version,
        pluginId: 'sample',
        status: 'uninstalled',
        data: body.purge ? 'purged' : 'retained',
      });
    }
    if (url === '/hh-api/v1/plugins/update' && body.name === name) {
      const update = {
        name,
        currentVersion: installed,
        latestVersion: '2.0.0',
        pluginId: 'sample',
      };
      if (failure)
        return Response.json([{ ...update, status: 'failed', ...failure, message: privateDetail }]);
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
            const response = await window.fetch('/hh-api' + path, { body: JSON.stringify(body) });
            const payload = await response.json();
            if (!response.ok) throw payload.error;
            return payload;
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
  async function uninstall(purge, cancel = false) {
    const before = posts.length;
    await click('plugins.uninstall');
    const dialog = document.querySelector('dialog[open]');
    const checkbox = dialog.querySelector('input[type="checkbox"]');
    if (
      !checkbox ||
      checkbox.checked ||
      !dialog.textContent.includes(t('plugins.uninstallConfirm'))
    )
      throw new Error('Uninstall must retain plugin data by default');
    if (purge) {
      await act(async () => checkbox.click());
      if (!checkbox.checked || !dialog.textContent.includes(t('plugins.uninstallPurgeHelp')))
        throw new Error('Missing purge scope');
    }
    await click(cancel ? 'desktop.action.cancel' : 'plugins.confirmUninstall', dialog);
    const body = posts.at(-1);
    if (
      cancel
        ? posts.length !== before
        : posts.length !== before + 1 ||
          body.target !== 'sample' ||
          body.by !== 'id' ||
          body.purge !== purge ||
          installed
    )
      throw new Error('Uninstall must use the selected id and explicit purge choice');
    if (!cancel)
      expectToast(
        purge ? 'plugins.uninstallPurged' : 'plugins.uninstallRetained',
        { name: 'sample' },
        'default',
      );
  }
  async function retryRefresh() {
    if (!findButton('plugins.install')?.disabled)
      throw new Error('A stale plugin list must block further changes');
    const before = posts.length;
    failRefresh = false;
    await click('plugins.retryRefresh');
    if (posts.length !== before || findButton('plugins.retryRefresh'))
      throw new Error('Retry should refresh status without replaying a mutation');
  }
  try {
    await act(async () =>
      root.render(
        <>
          <PluginsPanel onConnections={() => {}} />
          <DesktopToastLayer />
        </>,
      ),
    );
    expectToast('plugins.loadError');
    await retryRefresh();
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
      failRefresh = operation === 'install';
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
      if (failRefresh) {
        expectToast('plugins.installSuccess', { name, version }, 'default');
        expectToast('plugins.refreshError');
        await retryRefresh();
      }
    }
    const mismatch = {
      error: 'incompatible_runtime',
      requiredRuntimeApi: '^2',
      runtimeApiVersion: '1.0.0',
    };
    const params = {
      name,
      required: mismatch.requiredRuntimeApi,
      current: mismatch.runtimeApiVersion,
    };
    for (const [result, key] of [
      [mismatch, 'plugins.incompatibleRuntime'],
      [{ error: 'check_failed' }, 'plugins.checkFailed'],
      [{ error: 'update_failed', reason: 'activation_failed' }, 'plugins.activationFailed'],
      [{ error: 'restore_failed' }, 'plugins.restoreFailed'],
    ]) {
      failure = result;
      failRefresh = result.error === 'restore_failed';
      await click('plugins.update');
      expectToast(key, params);
      if (failRefresh) {
        expectToast('plugins.refreshError');
        if (!findButton('plugins.update')?.disabled || !findButton('plugins.uninstall')?.disabled)
          throw new Error('A stale list still allows changes');
        await retryRefresh();
      }
    }
    await uninstall(true, true);
    await uninstall(false);
    for (const [result, key] of [
      [mismatch, 'plugins.incompatibleInstall'],
      [{ error: 'download_failed' }, 'plugins.downloadFailed'],
      [{ error: 'invalid_package' }, 'plugins.invalidPackage'],
      [{ error: 'conflict' }, 'plugins.packageConflict'],
    ]) {
      failure = result;
      await requestInstall();
      expectToast(key, params);
      await click('desktop.action.cancel', document.querySelector('dialog[open]'));
    }
    failure = undefined;
    await requestInstall();
    deny = true;
    await click('plugins.installGrantSubmit', review('1.0.0'));
    expectToast('plugins.permissionDenied');
    if (document.querySelector('dialog[open]') || installed)
      throw new Error('A denied grant must close the review');
    deny = false;
    await requestInstall();
    loseReply = true;
    await click('plugins.installGrantSubmit', review('1.0.0'));
    expectToast('plugins.actionUnconfirmed');
    if (document.querySelector('dialog[open]') || !findButton('plugins.uninstall'))
      throw new Error('Reconcile a lost install reply before allowing a retry');
    await uninstall(true);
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
