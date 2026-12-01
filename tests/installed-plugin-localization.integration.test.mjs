import { testDirectory } from './support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { composePluginUi, localizePluginDisplay } from '../packages/plugin-sdk/dist/browser.js';
import { readConfig, startRuntimeService } from '../apps/runtime-service/dist/index.js';

const token = 'plugin-resource-fixture-token-32-chars';
const manifest = {
  id: 'fixture-ui',
  version: '1.0.0',
  kind: 'extension',
  implementation: 'experimental',
  contractVersion: 1,
  capabilities: ['http:register'],
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const root = await testDirectory('hh-plugin-loader-');
  await mkdir(join(root, 'ui'));
  const text = 'export function mount() {}';
  await writeFile(join(root, 'ui', 'index.js'), text);
  const ui = {
    contractVersion: 1,
    entries: { desktop: 'index.js' },
    files: [{ path: 'index.js', sha256: hash(text) }],
    contributions: [
      { id: 'page', kind: 'page', target: 'app.navigation', mode: 'append', label: 'Fixture page' },
      {
        id: 'tab',
        kind: 'slot',
        target: 'connections.tabs',
        mode: 'replace',
        replaces: 'core.sources',
        label: 'Fixture tab',
      },
    ],
  };
  await writeFile(
    join(root, 'server.mjs'),
    `
export const plugin = {
  manifest: ${JSON.stringify(manifest)},
  create(context) {
    context.http.register({method:'GET', path:'/status', async handle() { return {body: {scope: context.request.scope}}; }});
    return {};
  }
};`,
  );
  const entry = {
    manifest: { ...manifest, ui },
    module: './server.mjs',
    export: 'plugin',
    grants: ['http:register'],
    assets: './ui',
  };
  const catalog = join(root, 'plugins.json');
  return { root, entry, catalog };
}

async function runtime(t, f) {
  const defaults = JSON.parse(await readFile(process.env.HH_PLUGIN_CATALOG, 'utf8'));
  for (const entry of defaults.plugins)
    if (entry.manifest.kind !== 'pet')
      entry.module = resolve(process.env.HH_PLUGIN_CATALOG, '..', entry.module);
  await writeFile(
    f.catalog,
    JSON.stringify({
      version: 1,
      plugins: [defaults.plugins.find((item) => item.manifest.id === 'local'), f.entry],
    }),
  );
  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      gateway: { port: 0 },
      storage: { dataRoot: f.root },
      accounts: [{ tenantId: 'test', accountId: 'alice', token }],
      agent: { config: { workspaceRoot: join(f.root, 'pa') } },
      pluginCatalog: f.catalog,
      pluginDefaults: { [manifest.id]: { enabled: true } },
    },
  );
  const service = await startRuntimeService(config);
  t.after(() => service.stop());
  return (path) => fetch(service.url + path, { headers: { authorization: 'Bearer ' + token } });
}

test('plugin discovery preserves default texts, localized contributions and the same registered action', async (t) => {
  const f = await fixture(t);
  f.entry.manifest.name = 'English default';
  f.entry.manifest.description = 'Default description';
  f.entry.manifest.localization = {
    defaultLocale: 'en',
    translations: { 'zh-CN': { name: '中文名称', description: ' ' } },
  };
  const ui = f.entry.manifest.ui;
  ui.defaultLocale = 'en';
  ui.contributions[0].labels = { 'zh-CN': '中文页面' };
  const call = await runtime(t, f);

  const list = await (await call('/v1/plugins/catalog')).json();
  const installed = list.find((entry) => entry.manifest.id === manifest.id).manifest;
  const { items } = await (await call('/v1/plugins/ui?platform=desktop&uiApiVersion=1')).json();
  for (const [locale, name, label] of [
    ['en', 'English default', 'Fixture page'],
    ['zh-CN', '中文名称', '中文页面'],
    ['ja', 'English default', 'Fixture page'],
  ]) {
    const presentation = localizePluginDisplay(installed, locale);
    assert.equal(presentation.name, name);
    assert.equal(presentation.description, 'Default description');
    const [page] = composePluginUi('app.navigation', 'page', [], items, locale).items;
    assert.equal(page.id, 'fixture-ui:page');
    assert.equal(page.label, label);
    const [tab] = composePluginUi(
      'connections.tabs',
      'slot',
      [{ id: 'core.sources', label: 'Sources', order: 0, replaceable: true }],
      items,
      locale,
    ).items;
    assert.equal(tab.label, 'Fixture tab');
    const response = await call('/v1/plugins/fixture-ui/http/status');
    assert.equal(response.status, 200);
    assert.equal((await response.json()).scope.accountId, 'alice');
  }
});
