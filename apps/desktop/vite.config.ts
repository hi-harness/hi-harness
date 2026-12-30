import { defineConfig, type PreviewServer, type ViteDevServer } from 'vite';
import { Readable } from 'node:stream';
import { defaultRegistry, registryRoot } from './src/renderer/pages/discover/market.js';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { distributionRoot } from '../../scripts/dev/distribution.mjs';
import react from '@vitejs/plugin-react';
import { desktopAnalytics } from '../../scripts/build/desktop-analytics.mjs';
import { desktopVersion } from '../../scripts/build/desktop-version.mjs';
import { desktopSyncProxy } from './dev/sync-proxy.mjs';
import { desktopAccounts } from './dev/accounts.mjs';
import { styleWorkbench } from './dev/style-workbench.mjs';

const manifest = JSON.parse(readFileSync(resolve(distributionRoot, 'package.json'), 'utf8'));
const { hhDesktopPresentation: desktopPresentation, hhDesktopMessages } = manifest;
const analytics = desktopAnalytics(manifest);

// A fixed registry root prevents a web request from choosing the proxy's destination.
function marketServer(server: PreviewServer | ViteDevServer) {
  server.middlewares.use('/hh-market', async (req, res) => {
    try {
      const root = registryRoot(server.config.env.VITE_HH_MARKET_REGISTRY_URL || defaultRegistry);
      const url = new URL('.' + req.url, root);
      if (
        req.method !== 'GET' ||
        !url.href.startsWith(root) ||
        !/\.(json|zip)$/.test(url.pathname)
      ) {
        res.writeHead(400).end();
        return;
      }
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      const response = await fetch(url, { redirect: 'error', signal: controller.signal });
      if (!response.ok || !response.body) {
        res.writeHead(502).end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      Readable.fromWeb(response.body)
        .on('error', () => res.destroy())
        .pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(502).end();
    }
  });
}

// 工作台整页预览复用浏览器开发传输；凭据仍只由本机服务端持有。
const workbenchData = process.env['HH_UI_SOURCE_ROOT'] && process.env['HH_DATA_DIR'];
const workbenchMarker = workbenchData
  ? resolve(workbenchData, 'ui-workbench-preview.json')
  : undefined;
const workbenchOptions =
  workbenchMarker && existsSync(workbenchMarker)
    ? (JSON.parse(readFileSync(workbenchMarker, 'utf8')) as { connectionFile?: string })
    : undefined;
const workbenchConnectionFile =
  process.env['HH_UI_PREVIEW_CONNECTION_FILE'] ??
  (workbenchData && typeof workbenchOptions?.connectionFile === 'string'
    ? resolve(workbenchData, workbenchOptions.connectionFile)
    : undefined);
// 普通 native 开发保持 Swift 传输；仅工作台源码联调启用同源页面预览。
const configuredFile =
  workbenchConnectionFile ??
  (process.env['HH_DESKTOP_NATIVE_DEV'] === '1'
    ? undefined
    : (process.env['HH_DESKTOP_CONNECTION_FILE'] ?? process.env['HH_RUNTIME_CONNECTION_FILE']));
const file = configuredFile ? resolve(configuredFile) : undefined;
const connection =
  file && (!workbenchConnectionFile || existsSync(file))
    ? (JSON.parse(readFileSync(file, 'utf8')) as { url: string; token: string; agentId?: string })
    : undefined;
if (connection) {
  const url = new URL(connection.url);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    connection.token.length < 16 ||
    (connection.agentId !== undefined && !/^[A-Za-z0-9_.:-]{1,160}$/.test(connection.agentId))
  )
    throw new Error('invalid_runtime_connection');
}
const accounts = connection
  ? desktopAccounts(connection, file, {
      persistentGateway: process.env['HH_DESKTOP_NATIVE_DEV'] === 'windows',
    })
  : undefined;
const syncProxy = connection ? desktopSyncProxy(connection, accounts!.resolve) : undefined;
const checkout = fileURLToPath(new URL('../..', import.meta.url));
const hasGitMetadata = existsSync(resolve(checkout, '.git'));
const git = (...args: string[]) =>
  execFileSync('git', args, {
    cwd: checkout,
    encoding: 'utf8',
  }).trim();
const assembledSource = resolve(checkout, 'build-source.json');
const buildInfo = {
  version: process.env.HH_PACKAGED_DESKTOP_VERSION ?? desktopVersion,
  branch: hasGitMetadata ? git('rev-parse', '--abbrev-ref', 'HEAD') : 'unknown',
  revision: hasGitMetadata ? git('rev-parse', 'HEAD') : 'unknown',
  dirty: hasGitMetadata && Boolean(git('status', '--porcelain')),
  ...(existsSync(assembledSource) ? JSON.parse(readFileSync(assembledSource, 'utf8')) : {}),
  builtAt: new Date().toISOString(),
};
export default defineConfig({
  // Login needs the public distribution default before an authenticated bridge exists.
  // Compile its validated metadata into JS: bundled WebViews disallow fetch via CSP.
  define: {
    __HH_DESKTOP_ANALYTICS_ENDPOINT__: JSON.stringify(analytics?.endpoint ?? ''),
    __HH_BUILD_INFO__: JSON.stringify(buildInfo),
    __HH_DEFAULT_PET__: readFileSync(
      new URL('./public/hh-default-pet/pet.json', import.meta.url),
      'utf8',
    ),
  },
  resolve: { dedupe: ['react', 'react-dom'] },
  plugins: [
    { name: 'hh-market', configureServer: marketServer, configurePreviewServer: marketServer },
    styleWorkbench(),
    {
      name: 'hh-distribution-presentation',
      enforce: 'pre',
      resolveId(source, importer) {
        if (
          source === 'virtual:hh-onboarding-plugin-catalog' &&
          importer?.endsWith('/dev/onboarding-acceptance.js')
        )
          return resolve(distributionRoot, 'dist/plugin-catalog.json');
        if (
          source === './default-analytics.js' &&
          importer?.endsWith('/renderer/host/analytics.ts') &&
          analytics
        )
          return resolve(distributionRoot, analytics.entry);
        if (
          source === './default-edition-messages.js' &&
          importer?.endsWith('/renderer/i18n/locale.ts') &&
          hhDesktopMessages
        )
          return resolve(distributionRoot, hhDesktopMessages);
        if (
          source === './default-presentation.js' &&
          importer?.endsWith('/renderer/app/desktop-presentation.tsx') &&
          desktopPresentation
        )
          return resolve(distributionRoot, desktopPresentation);
      },
    },
    react(),
    {
      name: 'hh-build-info',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'build-info.json',
          source: JSON.stringify(buildInfo, null, 2) + '\n',
        });
      },
    },
    ...(connection ? [syncProxy!, accounts!.plugin(() => syncProxy!.closeConnections())] : []),
    ...(file && (connection || workbenchConnectionFile)
      ? [
          {
            name: 'hh-desktop-identity',
            configureServer(server) {
              server.watcher.add(file!);
              const restart = (changed: string) => {
                if (resolve(changed) === file) {
                  // Retire the old scope immediately, even if the replacement file is invalid.
                  accounts?.deactivate();
                  syncProxy?.closeBundle();
                  void server.restart();
                }
              };
              server.watcher.on('change', restart);
              server.watcher.on('unlink', restart);
              server.watcher.on('add', restart);
            },
          },
        ]
      : []),
  ],
  base: './',
  server: {
    host: '127.0.0.1',
    port: 4318,
    strictPort: true,
    fs: {
      deny: [
        '.env',
        '.env.*',
        '*.{crt,pem}',
        '**/.git/**',
        '**/desktop-connection.json',
        ...(file ? [file.replaceAll('\\', '/')] : []),
        '**/hh.json',
        '**/hh.local.json',
        '**/.runtime/**',
        '**/.data/**',
      ],
    },
  },
  preview: { host: '127.0.0.1', port: 4318, strictPort: true },
  build: { outDir: 'dist/web', emptyOutDir: true },
});
