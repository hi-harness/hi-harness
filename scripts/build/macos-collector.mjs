import { mkdir, mkdtemp, writeFile, access, cp, rm, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve, join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { root } from '../dev/workspaces.mjs';
import { distribution, distributionRoot } from '../dev/distribution.mjs';
import { nativeBuild, editionSource, nativeChannels } from './macos-distribution.mjs';
import { petContentDigest, validatePetAtlas } from '@hh/plugin-sdk';
import { readPackageAsset } from '@hh/fs';
import { createHash } from 'node:crypto';

const [destination, identity, mode, devMode] = process.argv.slice(2);
const development = mode === '--development';
const collectorIdentifier =
  (development ? 'dev.hh.runtime-development' : 'dev.hh.collector') +
  (distribution.package === '@hh/distribution-public' ? '.public' : '');
const devServer = devMode === '--dev-server';
if (
  process.platform !== 'darwin' ||
  !destination ||
  !identity ||
  (identity === '-' && !development) ||
  (devMode !== undefined && (!development || !devServer))
)
  throw new Error(
    'Usage: node scripts/build/macos-collector.mjs <stable .app path> <Apple signing identity | - --development [--dev-server]>',
  );
const app = resolve(destination);
if (!app.endsWith('.app')) throw new Error('Destination must be an application bundle');
const contents = join(app, 'Contents');
if (!devServer) await access(join(root, 'apps/desktop/dist/web/index.html'));
await mkdir(join(contents, 'Resources/companion'), { recursive: true });
const run = (command, args) => {
  const result = spawnSync(command, args, { stdio: 'pipe' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
};
// All native bundles use the same icon, including Dock/Finder and system notifications.
const iconDirectory = await mkdtemp(join(tmpdir(), 'hh-icons-'));
try {
  const iconset = join(iconDirectory, 'HH.iconset');
  await mkdir(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2])
      run('/usr/bin/sips', [
        '-z',
        String(size * scale),
        String(size * scale),
        join(root, 'apps/desktop/public/hh-app-icon.png'),
        '--out',
        join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`),
      ]);
  }
  run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', join(contents, 'Resources/HH.icns')]);
  run('/usr/bin/sips', [
    '-z',
    '88',
    '88',
    join(root, 'apps/desktop/public/hh-app-icon.png'),
    '--out',
    join(contents, 'Resources/HHStatusIcon.png'),
  ]);
} finally {
  await rm(iconDirectory, { recursive: true, force: true });
}
await cp(
  join(root, 'apps/desktop/public/hh-companion-still.png'),
  join(contents, 'Resources/companion/hh-companion-still.png'),
);
const catalogFile = join(distributionRoot, 'dist/plugin-catalog.json');
const catalog = JSON.parse(await readFile(catalogFile, 'utf8'));
const pet = catalog.plugins.find(
  (entry) => entry.manifest.kind === 'pet' && entry.manifest.id === catalog.desktop?.defaultPetId,
);
if (!pet || petContentDigest(pet.manifest, pet.files) !== pet.contentDigest)
  throw new Error('Missing or invalid distribution default Pet');
const petRoot = join(contents, 'Resources/companion/default-pet');
await rm(petRoot, { recursive: true, force: true });
for (const file of pet.files) {
  const bytes = await readPackageAsset(resolve(dirname(catalogFile), pet.assets), file.path);
  if (createHash('sha256').update(bytes).digest('hex') !== file.sha256)
    throw new Error('Default Pet integrity mismatch');
  const grid = [pet.manifest.pet, ...(pet.manifest.pet.sheets ?? [])].find(
    (g) => g.atlas === file.path,
  );
  validatePetAtlas(bytes, { ...pet.manifest.pet, ...grid });
  await mkdir(dirname(join(petRoot, file.path)), { recursive: true });
  await writeFile(join(petRoot, file.path), bytes);
}
await writeFile(
  join(petRoot, 'pet.json'),
  JSON.stringify({
    id: pet.manifest.id,
    name: pet.manifest.name,
    version: pet.manifest.version,
    description: pet.manifest.description,
    localization: pet.manifest.localization,
    translations: pet.manifest.translations,
    contentDigest: pet.contentDigest,
    status: 'available',
    definition: pet.manifest.pet,
    files: pet.files,
  }),
);
await rm(join(contents, 'Resources/web'), { recursive: true, force: true });
if (!devServer)
  await cp(join(root, 'apps/desktop/dist/web'), join(contents, 'Resources/web'), {
    recursive: true,
  });
await mkdir(join(contents, 'MacOS'), { recursive: true });
await writeFile(
  join(contents, 'Info.plist'),
  `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${collectorIdentifier}</string><key>CFBundleName</key><string>hi harness Collector</string>
<key>CFBundleExecutable</key><string>HHCollector</string><key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string><key>LSUIElement</key><true/>
<key>CFBundleIconFile</key><string>HH</string>
${nativeBuild?.infoPlist(true) ?? ''}
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>NSHighResolutionCapable</key><true/><key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>`,
);
const sources = [
  'apps/desktop/native/NotificationSource.swift',
  'apps/desktop/native/NotificationSubscriptions.swift',
  'apps/desktop/native/CollectorQueue.swift',
  'apps/desktop/native/CollectorApp.swift',
  'apps/desktop/native/DesktopCollector.swift',
  'apps/desktop/native/DesktopWindow.swift',
  'apps/desktop/native/DesktopLanguage.swift',
  'apps/desktop/native/DesktopAttachments.swift',
  'apps/desktop/native/CompanionState.swift',
  'apps/desktop/native/DesktopCompanion.swift',
  'apps/desktop/native/CompanionView.swift',
  'apps/desktop/native/CompanionSprite.swift',
  'apps/desktop/native/PetDefinition.swift',
  'apps/desktop/native/DesktopPets.swift',
  'apps/desktop/native/PetAppLink.swift',
  'apps/desktop/native/DesktopIdentity.swift',
  'apps/desktop/native/DesktopAccounts.swift',
  'apps/desktop/native/DesktopSync.swift',
  'apps/desktop/native/DesktopLocation.swift',
  'apps/desktop/native/BundledRuntime.swift',
  'apps/desktop/native/RuntimeLog.swift',
  'apps/desktop/native/DesktopStorage.swift',
  'apps/desktop/native/InstalledSetup.swift',
  'apps/desktop/native/DesktopUpdates.swift',
  'apps/desktop/native/EgoLiteInstaller.swift',
].map((file) => join(root, file));
const nativeRegistry = join(
  await mkdtemp(join(tmpdir(), 'hh-channel-build-')),
  'InstalledChannelActions.swift',
);
try {
  await writeFile(
    nativeRegistry,
    `import Foundation
typealias DesktopChannelAction = @MainActor (DesktopWindow, String, [String:Any]) async throws -> Any
@MainActor func installedChannelActions(_ config: CollectorConfig) -> [String:DesktopChannelAction] {
    [${nativeChannels.map((item) => JSON.stringify(item.id) + ': ' + item.factory + '(config)').join(', ') || ':'}]
}
`,
  );
  sources.push(editionSource, nativeRegistry, ...nativeChannels.map((item) => item.source));
  for (const file of sources) await access(file);
  for (const [command, args] of [
    [
      'xcrun',
      [
        'swiftc',
        '-target',
        process.arch === 'arm64' ? 'arm64-apple-macos14.0' : 'x86_64-apple-macos14.0',
        ...(devServer ? ['-D', 'HH_DESKTOP_DEV', '-g', '-Onone'] : []),
        ...sources,
        '-o',
        join(contents, 'MacOS/HHCollector'),
        '-lsqlite3',
      ],
    ],
    ['codesign', ['--force', '--options', 'runtime', '--sign', identity, app]],
    ['codesign', ['--verify', '--strict', app]],
  ]) {
    const result = spawnSync(command, args, { stdio: 'inherit' });
    if (result.status !== 0)
      throw result.error ?? new Error(command + ' failed (' + result.status + ')');
  }
} finally {
  await rm(dirname(nativeRegistry), { recursive: true, force: true });
}
console.info(`Signed desktop application: ${app}`);
