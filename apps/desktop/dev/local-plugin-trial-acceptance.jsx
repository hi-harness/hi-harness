import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { LocalPluginTrial } from '../src/renderer/pages/plugins/local-plugin-trial.js';
import { t } from '../src/renderer/i18n/locale.js';
import { DesktopToastLayer } from '../src/renderer/ui/result-toast.js';

export async function verifyLocalTrial() {
  const requests = [];
  const response = { name: '@example/probe', version: '1.0.0', pluginId: 'probe' };
  const previous = window.fetch;
  window.fetch = async (url, options) => {
    if (url !== '/hh-api/v1/plugins/install' || options.method !== 'POST')
      throw Error('Unexpected trial route');
    const request = JSON.parse(options.body);
    requests.push(request);
    return Response.json(
      request.inspect
        ? { ...response, kind: 'extension', permissions: ['secrets:manage'] }
        : { ...response, state: 'enabled' },
    );
  };
  const root = createRoot(document.getElementById('root'));
  let changed = 0;
  const button = (key) =>
    [...document.querySelectorAll('button')].find((item) => item.textContent === t(key));
  const click = async (key) => {
    const target = button(key);
    if (!target || target.disabled) throw Error('Trial button unavailable: ' + key);
    await act(async () => target.click());
  };
  async function choose(packed) {
    await click('plugins.trial.open');
    if (!button('plugins.trial.inspect')?.disabled) throw Error('Missing trial selection guard');
    const picker = document.querySelector(
      packed ? 'input[accept=".tgz"]' : 'input[webkitdirectory]',
    );
    const transfer = new DataTransfer();
    if (packed) transfer.items.add(new File(['packed'], 'probe.tgz'));
    else {
      for (const [path, text] of [
        [
          'package.json',
          JSON.stringify({
            hhPlugin: { entry: 'dist/main.js', ui: { files: [{ path: 'bundle.js' }] } },
          }),
        ],
        ['dist/main.js', 'entry'],
        ['ui/bundle.js', 'ui'],
        ['.env', 'secret'],
        ['node_modules/foo/index.js', 'dependency'],
        ['extra.json', 'private'],
      ]) {
        const f = new File([text], path.split('/').at(-1));
        Object.defineProperty(f, 'webkitRelativePath', { value: 'example/' + path });
        transfer.items.add(f);
      }
    }
    await act(async () => {
      picker.files = transfer.files;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    for (let i = 0; i < 100 && !button('plugins.trial.inspect')?.matches(':enabled'); i++) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    }
    await click('plugins.trial.inspect');
    const dialog = document.querySelector('dialog[open]');
    if (
      !dialog?.textContent.includes('secrets:manage') ||
      !dialog.textContent.includes('@example/probe@1.0.0') ||
      !button('plugins.trial.start')?.disabled
    )
      throw Error('Trial requires explicit approval after review');
    const reviewed = requests.at(-1);
    if (!reviewed.inspect) throw Error('File selection must not activate the trial');
    if (
      packed
        ? atob(reviewed.trial.archive) !== 'packed'
        : reviewed.trial.files.map((f) => f.path).join(',') !==
          'package.json,dist/main.js,ui/bundle.js'
    )
      throw Error('Unexpected files sent for trial');
  }
  try {
    await act(async () =>
      root.render(
        <>
          <LocalPluginTrial
            disabled={false}
            onChanged={async () => {
              changed++;
            }}
          />
          <DesktopToastLayer />
        </>,
      ),
    );
    await choose(false);
    await click('desktop.action.cancel');
    if (changed !== 0 || requests.length !== 1) throw Error('Cancelled trial ran');
    await choose(true);
    await act(async () => document.querySelector('dialog input[type=checkbox]').click());
    await click('plugins.trial.start');
    if (
      changed !== 1 ||
      requests.length !== 3 ||
      requests[2].inspect ||
      JSON.stringify(requests[1].trial) !== JSON.stringify(requests[2].trial) ||
      document.querySelector('dialog[open]')
    )
      throw Error('Trial must activate the exact reviewed bytes once');
  } finally {
    await act(async () => root.unmount());
    window.fetch = previous;
  }
}
