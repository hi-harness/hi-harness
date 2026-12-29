import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hhMetrics } from '../../packages/design-tokens/dist/theme.js';

const exec = promisify(execFile);

test(
  'WebKit renders a plugin through the bundled hh scheme and resolves its relative module',
  { skip: process.platform !== 'darwin', timeout: 60_000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'hh-plugin-webkit-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const activation = '00000000-0000-4000-8000-000000000001';
    const assetPath = '/v1/plugins/fixture-plugin/assets/1.0.0/' + activation + '/';
    const modules = new Map([
      [assetPath + 'index.js', "export { render } from './views/page.js';"],
      [
        assetPath + 'views/page.js',
        "export function render(el) { el.textContent = 'Plugin ready'; }",
      ],
    ]);
    const upstream = createServer((req, res) => {
      const code = modules.get(req.url);
      if (code === undefined || req.headers.authorization !== 'Bearer fixture-token') {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(code);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    t.after(() => {
      upstream.closeAllConnections();
      return new Promise((resolve) => upstream.close(resolve));
    });
    await writeFile(
      join(folder, 'index.html'),
      '<html><head><script type="module" src="hh://app/check.js"></script></head><body><main></main></body></html>',
    );
    const entry = 'hh://app/hh-plugins/fixture/fixture-plugin/1.0.0/' + activation + '/index.js';
    await writeFile(
      join(folder, 'check.js'),
      `const report = value => window.webkit.messageHandlers.result.postMessage(value);
try {
  const page = document.querySelector('main');
  const plugin = await import(${JSON.stringify(entry)});
  plugin.render(page);
  report(page.textContent);
} catch (error) { report(String(error)); }`,
    );
    const result = await runWebKit(t, folder, 'http://127.0.0.1:' + upstream.address().port);
    assert.equal(result, 'Plugin ready');
  },
);

async function runWebKit(t, folder, upstream = '') {
  const binary = join(folder, 'webkit-check');
  await exec(
    'xcrun',
    [
      'swiftc',
      'apps/desktop/native/DesktopLocation.swift',
      'tests/desktop/native-plugin-ui.swift',
      '-o',
      binary,
    ],
    { signal: t.signal },
  );
  const { stdout } = await exec(binary, [folder, upstream, 'fixture-token'], { signal: t.signal });
  return stdout.trim();
}

// Inspect the bundled cascade. Checking the root tokens alone misses local overrides.
test(
  'WebKit preserves theme colors on actions, preview tabs, selections and usage charts',
  {
    skip: process.platform !== 'darwin',
    timeout: 60_000,
  },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'hh-theme-webkit-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    await exec('node_modules/.bin/vite', ['build', '--outDir', folder], {
      cwd: 'apps/desktop',
      signal: t.signal,
    });
    const index = await readFile(join(folder, 'index.html'), 'utf8');
    const link = index.match(/<link [^>]*rel="stylesheet"[^>]*>/)?.[0];
    assert.ok(link);
    await writeFile(
      join(folder, 'index.html'),
      `<!doctype html><html><head>${link}
    <style>
      :root { ${Object.entries(hhMetrics)
        .map(([key, value]) => '--' + key + ':' + value)
        .join(';')} }
      * { transition: none !important; animation: none !important }</style>
    <script type="module" src="hh://app/check.js"></script></head><body>
    <div class="composer"><button class="icon-button send"></button></div>
    <div class="task-confirmation"><div class="item-actions"><button class="pill primary"></button></div></div>
    <div class="goal-new-dialog"><footer><button class="pill primary"></button></footer></div>
    <div class="sheet-actions"><button class="sheet-save"></button></div>
    <div class="prd-dialog idea-preview"><button class="pill primary"></button></div>
    <div class="goal-tabs"><button aria-selected="true"></button></div>
    <div class="usage-chart"><svg>${[1, 2, 3, 4, 5].map((i) => `<rect fill="var(--usage-chart-${i})"/>`).join('')}</svg></div>
    <aside class="chat-artifact-panel">
      <div class="preview-resize"></div>
      <header class="chat-artifact-header">
        <div class="preview-tabs" role="tablist">
          <div class="preview-tab" data-active="true">
            <button role="tab" aria-selected="true"><svg></svg><span class="preview-tab-title">A very long document name for the preview.md</span></button>
            <button class="icon-button"></button>
          </div>
          <div class="preview-tab" data-active="false">
            <button role="tab" aria-selected="false">Notes</button>
            <button class="icon-button"></button>
          </div>
        </div>
        <button class="icon-button preview-expand"></button>
        <button class="icon-button preview-close-all"></button>
      </header>
      <div class="preview-tab-content">
        <div class="artifact-preview">
          <header>
            <div class="preview-path message-markdown"><span>
              <button class="markdown-file-link"><span class="markdown-file-link-label">/workspace/docs/${'directory/'.repeat(12)}preview.md</span></button>
              <button class="markdown-file-copy">Copy</button>
            </span></div>
            <button class="preview-mode" aria-pressed="true">Preview</button>
            <button class="icon-button"></button>
          </header>
          <div class="artifact-preview-body" data-kind="text"><pre class="artifact-text">source</pre></div>
        </div>
      </div>
    </aside>
    </body></html>`,
    );
    await writeFile(join(folder, 'check.js'), '(' + checkTheme.toString() + ')()');
    assert.equal(await runWebKit(t, folder), 'ok');
  },
);

function checkTheme() {
  const root = document.documentElement;
  const probe = document.createElement('canvas').getContext('2d');
  function rgb(color) {
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = color;
    probe.fillRect(0, 0, 1, 1);
    return probe.getImageData(0, 0, 1, 1).data.join(',');
  }
  const report = (message) => window.webkit.messageHandlers.result.postMessage(message);
  root.style.setProperty('--hh-primary-background', '#663399');
  root.style.setProperty('--hh-primary-foreground', '#ffffff');
  const tabs = new Set();
  const highlights = new Set();
  const toolbar = document.querySelector('.artifact-preview > header');
  const path = toolbar.querySelector('.markdown-file-link-label');
  const source = toolbar.querySelector('.preview-mode');
  const style = (selector) => getComputedStyle(document.querySelector(selector));
  for (const [scheme, accent] of [
    ['light', '#000000'],
    ['dark', '#ffffff'],
    ['light', '#ffed99'],
  ]) {
    root.className = scheme;
    root.style.colorScheme = scheme;
    root.style.setProperty('--accent', accent);
    for (const button of document.querySelectorAll('.send, .primary, .sheet-save')) {
      const style = getComputedStyle(button);
      if (rgb(style.backgroundColor) !== rgb('#663399') || rgb(style.color) !== rgb('#ffffff'))
        return report('Mismatched action in ' + scheme + ': ' + button.parentElement.className);
    }
    tabs.add(rgb(getComputedStyle(document.querySelector('.goal-tabs button')).borderBottomColor));
    const active = style('.preview-tab[data-active="true"]');
    source.setAttribute('aria-pressed', 'false');
    const idle = getComputedStyle(source).backgroundColor;
    source.setAttribute('aria-pressed', 'true');
    const mode = getComputedStyle(source);
    highlights.add(rgb(active.backgroundColor));
    if (
      idle === mode.backgroundColor ||
      active.backgroundColor !== mode.backgroundColor ||
      style('.preview-tab svg').color !== mode.color ||
      style('.artifact-text').color !== getComputedStyle(root).color ||
      style('.preview-tab[data-active="false"] .icon-button').opacity !== '0'
    )
      return report('Incorrect preview colors or inactive tab for ' + accent);
    if (
      style('.chat-artifact-header').height !== '46px' ||
      style('.preview-tab-title').textOverflow !== 'ellipsis' ||
      mode.minHeight !== '30px' ||
      style('.preview-expand').display !== 'none' ||
      style('.preview-resize').display !== 'none'
    )
      return report('Incorrect narrow preview layout for ' + accent);
    if (toolbar.scrollWidth > toolbar.clientWidth || path.scrollWidth <= path.clientWidth)
      return report('Long preview path did not truncate inside the toolbar');
    const fills = Array.from(document.querySelectorAll('.usage-chart rect'), (rect) =>
      rgb(getComputedStyle(rect).fill),
    );
    if (new Set(fills).size !== 5) return report('Indistinguishable chart series for ' + accent);
  }
  if (highlights.size !== 3) return report('Preview selection did not follow the accent');
  report(tabs.size === 3 ? 'ok' : 'Tab underline did not follow the accent');
}
