import '../../scripts/dev/distribution.mjs';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { desktopAccounts } from '../../apps/desktop/dev/accounts.mjs';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { startHubRelayServer } from '../../apps/hub/dist/index.js';
const browser =
  process.env.CHROME_BIN ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome');
test('Desktop guest guidance, connection settings, QR issue, refresh and clear in both languages', () =>
  acceptance());
async function acceptance() {
  const dir = await mkdtemp(join(tmpdir(), 'hh-remote-pairing-'));
  const token = randomBytes(32).toString('hex');
  const relay = await startHubRelayServer({ host: '127.0.0.1', port: 0 });
  let service, chrome, proxy;
  try {
    const runtimeConfigPath = join(dir, 'profiles.json');
    await writeFile(
      runtimeConfigPath,
      JSON.stringify({
        profiles: [
          {
            profileId: 'claude-code',
            kind: 'claude-code',
            cwd: dir,
            command: process.execPath,
            commandArgs: [
              resolve('packages/harness-driver-claude-code/tests/fixtures/mock-claude.mjs'),
            ],
          },
        ],
      }),
    );
    service = await startRuntimeService(
      readConfig(
        {},
        {
          version: 1,
          runtimeConfigPath,
          logLevel: 'silent',
          gateway: {
            host: '127.0.0.1',
            port: 0,
            directAccess: { host: '127.0.0.1', port: 0 },
            hubAccess: { allowInsecureLoopbackHttp: true },
          },
          storage: { dataRoot: dir },
          agent: { config: { workspaceRoot: join(dir, 'agents') } },
          accounts: [{ tenantId: 'local', accountId: 'local-user', token, manageHarnesses: true }],
        },
      ),
      {
        discoverLocalIps: () => [],
      },
    );
    const desktop = desktopAccounts({ url: service.url, token }, dir, {
      ownsManagementTarget: true,
    });
    const out = await build({
      bundle: true,
      write: false,
      format: 'esm',
      jsx: 'automatic',
      outfile: dir + '/app.js',
      entryPoints: ['apps/desktop/dev/remote-pairing-acceptance.jsx'],
      loader: { '.md': 'text', '.svg': 'dataurl', '.png': 'dataurl', '.woff2': 'dataurl' },
      define: {
        __TEST_RELAY__: JSON.stringify({ url: relay.url, token: relay.hostToken }),
        'import.meta.env.DEV': 'false',
        'import.meta.env.PROD': 'false',
        __HH_BUILD_INFO__: '{}',
        'process.env.NODE_ENV': '"production"',
        __HH_DEFAULT_PET__: await readFile('apps/desktop/public/hh-default-pet/pet.json', 'utf8'),
      },
    });
    let base;
    const handle = desktop.handler(
      () => base,
      () => {},
      true,
    );
    const done = Promise.withResolvers();
    // Route one request through the actual desktop proxy for an externally managed Runtime.
    proxy = createServer((req, res) => {
      void handle(req, res, async () => {
        const path = req.url.split('?')[0];
        if (path === '/') {
          res.setHeader('Content-Type', 'text/html');
          res.end(
            '<!doctype html><meta charset=utf-8><link rel=stylesheet href="/app.css"><div id=root></div><script>window.onerror=(msg)=>fetch("/failure?m="+encodeURIComponent(msg.slice(0,100))); window.onunhandledrejection=e=>window.onerror(String(e.reason));</script><script type=module src=/app.js></script>',
          );
        } else if (path === '/app.js' || path === '/app.css') {
          res.setHeader('Content-Type', path.endsWith('js') ? 'text/javascript' : 'text/css');
          res.end(out.outputFiles.find((f) => f.path.endsWith(path))?.contents);
        } else if (path === '/done') {
          res.end();
          done.resolve();
        } else if (path === '/failure') {
          res.end();
          done.reject(Error(decodeURIComponent(req.url).slice(0, 140)));
        } else res.writeHead(404).end();
      });
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    base = 'http://127.0.0.1:' + proxy.address().port;
    chrome = spawn(
      browser,
      [
        '--headless',
        '--window-size=1280,900',
        '--disable-dev-shm-usage',
        '--no-proxy-server',
        '--disable-extensions',
        '--disable-default-apps',
        '--disable-gpu',
        '--disable-background-networking',
        '--disable-sync',
        '--no-first-run',
        '--no-default-browser-check',
        '--user-data-dir=' + join(dir, 'chrome'),
        base,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    chrome.stderr.resume();
    chrome.on('error', (e) => done.reject(e));
    chrome.on('exit', (c) => done.reject(Error('exit ' + c)));
    await Promise.race([
      done.promise,
      new Promise((_, rej) => setTimeout(() => rej(Error('timeout')), 90000).unref()),
    ]);
  } finally {
    if (chrome?.pid && chrome.exitCode === null) {
      chrome.kill();
      await once(chrome, 'exit').catch(() => {});
    }
    proxy?.close();
    await service?.stop();
    await relay.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
