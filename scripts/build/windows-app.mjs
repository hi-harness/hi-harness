import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { auditBundleCredentials } from './audit-bundle-credentials.mjs';
import { auditDistribution } from './audit-distribution.mjs';
import { pathToFileURL } from 'node:url';
import { desktopConfigRoot, distribution, distributionRoot } from '../dev/distribution.mjs';
import { root } from '../dev/workspaces.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('Build the Windows package on Windows x64.');
const manifestFile = JSON.parse(await readFile(join(distributionRoot, 'package.json'), 'utf8'));
const { artifactPrefix, tools } = manifestFile.hhWindowsBuild;
const editionTools = tools
  ? await import(pathToFileURL(join(distributionRoot, tools)).href)
  : undefined;
const stageOnly = process.argv.length === 3 && process.argv[2] === '--stage';
const withSetup = process.argv[2] === '--exe';
const candidate = withSetup && process.argv[3] === '--local-candidate';
if (
  !stageOnly &&
  (withSetup ? process.argv.length !== (candidate ? 4 : 3) : process.argv.length !== 2)
)
  throw new Error('Usage: pnpm package:win [--stage] or pnpm package:win:exe [--local-candidate]');
const publisher = process.env.HH_MSIX_PUBLISHER?.trim();
if (!publisher?.startsWith('CN=') || /[\r\n]/.test(publisher))
  throw new Error('Set HH_MSIX_PUBLISHER to the fixed certificate subject.');
const thumbprint = process.env.HH_MSIX_CERT_SHA1;
const timestamp = process.env.HH_MSIX_TIMESTAMP_URL;
if (withSetup && (publisher === 'CN=HH Desktop Local Test') !== candidate)
  throw new Error(
    'Release builds require the release publisher; --local-candidate requires the local test publisher.',
  );
if (
  !stageOnly &&
  (!/^[0-9a-f]{40}$/i.test(thumbprint ?? '') ||
    (!candidate &&
      (!URL.canParse(timestamp) || !['http:', 'https:'].includes(new URL(timestamp).protocol))))
)
  throw new Error('Set HH_MSIX_CERT_SHA1 and HH_MSIX_TIMESTAMP_URL to sign the package.');
const [major, minor, patch] = process.versions.node.split('.').map(Number);
if (major !== 22 || minor < 22 || (minor === 22 && patch < 3))
  throw new Error('Use standalone Node 22.22.3+ (22.x).');
function run(exe, args, cwd = root) {
  if (exe === process.execPath && args[0] === pnpm && pnpm.toLowerCase().endsWith('.exe'))
    return execFileSync(pnpm, args.slice(1), { cwd, stdio: 'inherit' });
  return execFileSync(exe, args, { cwd, stdio: 'inherit' });
}
const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error('Run through pnpm package:win.');
const dist = join(root, '.runtime/windows-dist');
await mkdir(dist, { recursive: true });
const stage = await mkdtemp(join(dist, 'build-'));
const payload = join(stage, 'package');
const resources = join(payload, 'Resources');
const app = join(resources, 'app');
const node = join(resources, 'bin/node.exe');
const windows = join(root, 'apps/desktop/native-windows');
const releaseFile = join(desktopConfigRoot, 'desktop-release.json');
const release = JSON.parse(await readFile(releaseFile, 'utf8'));
if (release.testVersion || release.previewVersion)
  throw new Error('A production release configuration is required.');
const productVersion = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/.exec(
  release.version,
);
if (
  !productVersion ||
  release.version === '0.0.0' ||
  productVersion.slice(1).some((part) => Number(part) > 65535)
)
  throw new Error('Windows packaging requires a valid three-part product version.');
const windowsRevision = release.windowsRevision ?? 0;
if (!Number.isInteger(windowsRevision) || windowsRevision < 0 || windowsRevision > 65535)
  throw new Error('Windows packaging requires a revision between 0 and 65535.');
const version = release.version + '.' + windowsRevision;
process.env.HH_PACKAGED_DESKTOP_VERSION = version;
const suffix = candidate ? '-x64-LOCAL-TEST' : '-x64';
const msixName = artifactPrefix + '-' + version + suffix + '.msix';
const setupName = artifactPrefix + '-Setup-' + version + suffix + '.exe';
const artifacts = withSetup ? [msixName, setupName] : [msixName];
if (
  !stageOnly &&
  artifacts.some((name) => [name, name + '.sha256'].some((f) => existsSync(join(dist, f))))
)
  throw new Error(
    'The versioned output already exists. Choose a new Windows version or wrap the signed MSIX with Packaging/Setup/New-Setup.ps1.',
  );
run(process.execPath, [pnpm, 'clean']);
run(process.execPath, [pnpm, 'build']);
run('dotnet', [
  'publish',
  join(windows, 'HH.Desktop.Windows'),
  ...(existsSync(join(distributionRoot, 'windows/WindowsEdition.cs'))
    ? ['-p:HHWindowsEditionFile=' + join(distributionRoot, 'windows/WindowsEdition.cs')]
    : []),
  '-c',
  'Release',
  '-r',
  'win-x64',
  '--self-contained',
  'true',
  '-o',
  payload,
]);
await mkdir(dirname(node), { recursive: true });
await copyFile(process.execPath, node);
await copyFile(join(dirname(process.execPath), 'LICENSE'), join(resources, 'Node-LICENSE.txt'));
await copyFile(join(windows, 'pet-sheet.mjs'), join(resources, 'pet-sheet.mjs'));
await copyFile(releaseFile, join(resources, 'release-config.json'));
await copyFile(
  join(root, 'apps/desktop/dev/windows-worker-gate.mjs'),
  join(resources, 'worker-gate.mjs'),
);
await build({
  entryPoints: [join(windows, 'installed-entry.mjs')],
  outfile: join(resources, 'installed-entry.mjs'),
  platform: 'node',
  target: 'node22',
  format: 'esm',
  bundle: true,
  banner: {
    js: "import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);",
  },
  // ws works with its built-in JS implementation.
  define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
});
const adapterDirectory = join(stage, 'harness-adapter');
run(process.execPath, [
  join(root, 'scripts/build/harness-adapter.mjs'),
  '--output',
  adapterDirectory,
]);
run(process.execPath, [
  pnpm,
  '--dir',
  adapterDirectory,
  '--config.node-linker=hoisted',
  '--config.package-import-method=copy',
  'install',
  '--prod',
  '--ignore-workspace',
  '--ignore-scripts',
]);
run(process.execPath, [
  pnpm,
  '--filter',
  distribution.package,
  '--config.inject-workspace-packages=true',
  '--config.node-linker=hoisted',
  '--config.package-import-method=copy',
  'deploy',
  '--prod',
  app,
]);
const packagedAdapter = join(app, 'node_modules/@hh/harness-adapter');
await rm(packagedAdapter, { recursive: true });
await rename(adapterDirectory, packagedAdapter);
await rm(join(packagedAdapter, 'pnpm-lock.yaml'), { force: true });
await rm(join(packagedAdapter, 'node_modules/.modules.yaml'), { force: true });
await rm(join(packagedAdapter, 'node_modules/.pnpm/lock.yaml'), { force: true });
// deploy uses absolute file: resolutions during installation. Ship only the product manifest.
await copyFile(join(distributionRoot, 'package.json'), join(app, 'package.json'));
for (const metadata of [
  'pnpm-lock.yaml',
  'node_modules/.pnpm/lock.yaml',
  'node_modules/.modules.yaml',
  'node_modules/.pnpm-workspace-state-v1.json',
])
  await rm(join(app, metadata), { force: true });
await editionTools?.configureDeployment(app, release.version);
await rename(join(app, 'node_modules/@hh/desktop/dist/web'), join(resources, 'web'));
const buildInfo = JSON.parse(await readFile(join(resources, 'web/build-info.json'), 'utf8'));
await writeFile(
  join(resources, 'build-info.json'),
  JSON.stringify({ ...buildInfo, architecture: 'x64', node: process.version }) + '\n',
);
run(
  node,
  [
    join(app, 'dist/desktop.js'),
    'bundle',
    join(desktopConfigRoot, 'desktop-bundle.json'),
    resources,
  ],
  stage,
);
run(process.execPath, [
  join(root, 'apps/runtime-service/scripts/build-plugins.mjs'),
  join(resources, 'harness-plugins'),
  '--entries-only',
]);
await editionTools?.bundleTools({ root, resources, node: process.execPath });
// Check the real Windows native modules with the embedded Node before packaging.
run(
  node,
  [
    '--input-type=commonjs',
    '-e',
    "require('./node_modules/@hh/harness-adapter/dist/selected-harnesses.cjs')",
  ],
  app,
);
run(node, ['-e', "require('node:sqlite')"], app);
const buildDependencies = createRequire(join(root, 'packages/memory/package.json'));
const sharp = createRequire(buildDependencies.resolve('@huggingface/transformers'))('sharp');
const assets = join(payload, 'Assets');
await mkdir(assets);
for (const [name, size] of [
  ['StoreLogo', 50],
  ['Square150', 150],
  ['Square44', 44],
])
  await sharp(join(resources, 'web/hh-app-icon.png'))
    .resize(size, size)
    .png()
    .toFile(join(assets, name + '.png'));
for (const size of [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256]) {
  const icon = await sharp(join(resources, 'web/hh-app-icon.png'))
    .resize(size, size)
    .png()
    .toBuffer();
  for (const variant of ['', '_altform-unplated', '_altform-lightunplated'])
    await writeFile(join(assets, `Square44.targetsize-${size}${variant}.png`), icon);
}

const manifest = await readFile(
  join(distributionRoot, 'windows/Packaging/AppxManifest.xml'),
  'utf8',
);
await writeFile(
  join(payload, 'AppxManifest.xml'),
  manifest
    .replace('{{VERSION}}', version)
    .replace('{{PUBLISHER}}', () =>
      publisher
        .replaceAll('&', '&amp;')
        .replaceAll('"', '&quot;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;'),
    ),
);
const priConfig = join(stage, 'pri-config.xml');
const priRoot = join(stage, 'pri-assets');
await cp(assets, join(priRoot, 'Assets'), { recursive: true });
await copyFile(join(payload, 'AppxManifest.xml'), join(priRoot, 'AppxManifest.xml'));
run('makepri.exe', ['createconfig', '/cf', priConfig, '/dq', 'en-US']);
run('makepri.exe', [
  'new',
  '/pr',
  priRoot,
  '/cf',
  priConfig,
  '/mn',
  join(priRoot, 'AppxManifest.xml'),
  '/of',
  join(stage, 'resources.pri'),
]);
await rename(join(stage, 'resources.pri'), join(payload, 'resources.pri'));
console.info(await auditDistribution(app));
async function rejectLinks(dir) {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const file = join(dir, item.name);
    if (item.isSymbolicLink())
      throw new Error('Package cannot contain a junction or symlink: ' + file);
    if (item.isDirectory()) await rejectLinks(file);
  }
}
await rejectLinks(payload);
await auditBundleCredentials(payload);
// AppX evaluates each payload file. Keep runtime code and source maps, but omit type
// declarations from the installed dependencies after auditing the complete package.
let omittedDeclarations = 0;
for (const entry of await readdir(resources, { withFileTypes: true })) {
  const modules = join(resources, entry.name, 'node_modules');
  if (!entry.isDirectory() || !existsSync(modules)) continue;
  for (const file of await readdir(modules, { recursive: true, withFileTypes: true })) {
    if (file.isFile() && /\.d\.[cm]?ts(?:\.map)?$/.test(file.name)) {
      await rm(join(file.parentPath, file.name));
      omittedDeclarations++;
    }
  }
}
console.info(
  `Omitted ${omittedDeclarations} TypeScript declaration files from the Windows package.`,
);
if (stageOnly) {
  console.info('Validated package layout: ' + payload);
} else {
  // Run from a Windows SDK developer shell. The certificate stays in the user store.
  const msix = join(stage, msixName);
  run('makeappx.exe', ['pack', '/d', payload, '/p', msix]);
  run('signtool.exe', [
    'sign',
    '/fd',
    'SHA256',
    '/sha1',
    thumbprint,
    ...(!candidate ? ['/tr', timestamp, '/td', 'SHA256'] : []),
    msix,
  ]);
  run('signtool.exe', ['verify', '/pa', '/all', msix]);
  if (withSetup) {
    const webView = process.env.HH_WEBVIEW2_INSTALLER;
    run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'RemoteSigned',
      '-File',
      join(windows, 'Packaging/Setup/New-Setup.ps1'),
      '-EditionPackaging',
      join(distributionRoot, 'windows/Packaging'),
      '-Package',
      msix,
      '-Output',
      join(stage, setupName),
      ...(webView ? ['-WebView2Installer', webView] : []),
      ...(candidate ? ['-Flavor', 'LocalCandidate'] : []),
    ]);
  }
  // A published version is immutable. Running the same build cannot overwrite it.
  await copyFile(join(windows, 'Packaging/Install-HH.ps1'), join(dist, 'Install-HH.ps1'));
  const published = [];
  try {
    for (const name of artifacts) {
      const hash = createHash('sha256');
      for await (const bytes of createReadStream(join(stage, name))) hash.update(bytes);
      await writeFile(join(stage, name + '.sha256'), hash.digest('hex') + '  ' + name + '\n');
      for (const file of [name, name + '.sha256']) {
        const out = join(dist, file);
        await copyFile(join(stage, file), out, constants.COPYFILE_EXCL);
        published.push(out);
      }
    }
  } catch (error) {
    for (const file of published) await rm(file);
    throw error;
  }
  for (const name of artifacts) console.info(join(dist, name));
}
