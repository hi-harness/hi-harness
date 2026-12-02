import { defineConfig } from 'vite';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { distributionRoot } from '../../scripts/dev/distribution.mjs';
import react from '@vitejs/plugin-react';
import { desktopVersion } from '../../scripts/build/desktop-version.mjs';
import { desktopSyncProxy } from './dev/sync-proxy.mjs';
import { desktopAccounts } from './dev/accounts.mjs';

const { hhDesktopPresentation: desktopPresentation, hhDesktopMessages } = JSON.parse(
  readFileSync(resolve(distributionRoot, 'package.json'), 'utf8'),
) as { hhDesktopPresentation?: string; hhDesktopMessages?: string };

// Browser development only: the native app keeps credentials in its Swift transport.
const configuredFile =
  process.env['HH_DESKTOP_NATIVE_DEV'] === '1'
    ? undefined
    : (process.env['HH_DESKTOP_CONNECTION_FILE'] ?? process.env['HH_RUNTIME_CONNECTION_FILE']);
const file = configuredFile ? resolve(configuredFile) : undefined;
const connection = file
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
    __HH_BUILD_INFO__: JSON.stringify(buildInfo),
    __HH_DEFAULT_PET__: readFileSync(
      new URL('./public/hh-default-pet/pet.json', import.meta.url),
      'utf8',
    ),
  },
  resolve: { dedupe: ['react', 'react-dom'] },
  plugins: [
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
          source === './default-edition-messages.js' &&
          importer?.endsWith('/renderer/locale.ts') &&
          hhDesktopMessages
        )
          return resolve(distributionRoot, hhDesktopMessages);
        if (
          source === './default-presentation.js' &&
          importer?.endsWith('/renderer/desktop-presentation.tsx') &&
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
    ...(connection
      ? [
          syncProxy!,
          accounts!.plugin(() => syncProxy!.closeConnections()),
          {
            name: 'hh-desktop-identity',
            configureServer(server) {
              server.watcher.add(file!);
              const restart = (changed: string) => {
                if (resolve(changed) === file) {
                  // Retire the old scope immediately, even if the replacement file is invalid.
                  accounts!.deactivate();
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
