import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pnpmCommand } from './workspaces.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function splitDirectories(value) {
  if (!value) return [];
  return value
    .split(process.platform === 'win32' ? /[,;]/ : /[:,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Parse dev-only --local-plugin flags and HH_DEV_LOCAL_PLUGINS env without affecting desktop args. */
export function parseLocalPluginArgs(argv = [], env = process.env) {
  const directories = splitDirectories(env.HH_DEV_LOCAL_PLUGINS);
  const remainingArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--local-plugin') {
      const next = argv[++i];
      if (!next || next.startsWith('--'))
        throw new Error('Usage: --local-plugin <directory-or-.tgz>');
      directories.push(next);
    } else if (arg.startsWith('--local-plugin=')) {
      const value = arg.slice('--local-plugin='.length).trim();
      if (!value) throw new Error('Usage: --local-plugin=<directory-or-.tgz>');
      directories.push(value);
    } else {
      remainingArgs.push(arg);
    }
  }
  const unique = [...new Set(directories.map((dir) => resolve(dir)))];
  return { directories: unique, remainingArgs };
}

async function packageMetadata(dir) {
  const { readPackageAsset } = await import('@hi-harness/fs');
  return JSON.parse(new TextDecoder().decode(await readPackageAsset(dir, 'package.json')));
}

async function loadLocalPluginDescriptor(pluginDir) {
  const { readPackageAsset } = await import('@hi-harness/fs');
  const { checkPluginRuntimeApi } = await import('@hi-harness/plugin-sdk');
  const pkg = await packageMetadata(pluginDir);
  const descriptor = pkg.hhPlugin;
  if (!descriptor || typeof descriptor !== 'object')
    throw new Error(`Local plugin ${pluginDir} is missing package.json "hhPlugin" metadata`);
  checkPluginRuntimeApi(descriptor.runtimeApi);
  const entry = (descriptor.entry ?? 'extension.mjs').replace(/^\.\//, '');
  await readPackageAsset(pluginDir, entry);
  const entryPath = resolve(pluginDir, entry);
  const exportName = descriptor.export ?? 'default';
  const loaded = await import(pathToFileURL(entryPath).href);
  const definition = loaded[exportName];
  if (!definition?.manifest?.id)
    throw new Error(`Local plugin ${entryPath} does not export "${exportName}" with a manifest`);
  return { pluginDir, pkg, descriptor, entryPath, exportName, definition };
}

export async function resolveLocalPluginIds(directories) {
  if (directories.some(isPluginArchive))
    throw new Error('Stop the running Runtime and start it with --local-plugin to test this .tgz.');
  return Promise.all(
    directories.map(async (dir) => (await loadLocalPluginDescriptor(dir)).definition.manifest.id),
  );
}

export const isPluginArchive = (source) => /\.tgz$/i.test(source);

async function catalogEntry({ pluginDir, descriptor, entryPath, exportName, definition }) {
  const { readPackageAsset } = await import('@hi-harness/fs');
  let ui;
  let assets;
  if (descriptor.ui) {
    const files = [];
    for (const file of descriptor.ui.files ?? []) {
      const path = typeof file === 'string' ? file : file.path;
      const bytes = await readPackageAsset(pluginDir, 'ui/' + path);
      files.push({ path, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    ui = { ...descriptor.ui, files };
    assets = relative(dirname(entryPath), join(pluginDir, 'ui')).replaceAll('\\', '/') || '.';
    if (!assets.startsWith('.')) assets = './' + assets;
  }
  const storageCollections = (descriptor.permissions ?? [])
    .filter((permission) => permission.startsWith('storage:intercept:'))
    .map((permission) => permission.slice('storage:intercept:'.length));
  return {
    manifest: { ...definition.manifest, ...(ui && { ui }) },
    ...(assets && { assets }),
    module: entryPath,
    export: exportName,
    grants: definition.manifest.capabilities ?? [],
    ...(storageCollections.length && { storageCollections }),
  };
}

// Local plugin entries may point at compiled dist/*.js. Watch those outputs as well.
export async function watchLocalPlugins(sources, changed) {
  const { watchSources, watchFiles } = await import('./watch.mjs');
  const closeDirs = watchSources(
    sources.filter((source) => !isPluginArchive(source)),
    changed,
    () => true,
    true,
  );
  const closeFiles = watchFiles(sources.filter(isPluginArchive), changed);
  return () => {
    closeDirs();
    closeFiles();
  };
}

async function trialRegistration(tempDir, source, directoryPackage) {
  const { prepareExtension } = await import('@hi-harness/plugin-sdk');
  const { pluginPackageSpec } = await import('@hi-harness/contracts');
  const directory = randomUUID();
  const prefix = join(tempDir, directory);
  await mkdir(prefix);
  let name = directoryPackage?.name;
  if (!directoryPackage) {
    if (!(await stat(source)).isFile()) throw new Error('Expected a local .tgz file');
    await writeFile(join(prefix, 'package.json'), JSON.stringify({ private: true }));
    const [command, args] = pnpmCommand([
      'add',
      '--ignore-workspace',
      '--ignore-scripts',
      '--save-exact',
      '--',
      source,
    ]);
    await promisify(execFile)(command, args, { cwd: prefix, windowsHide: true, timeout: 120_000 });
    const project = JSON.parse(await readFile(join(prefix, 'package.json'), 'utf8'));
    const names = Object.keys(project.dependencies ?? {});
    if (names.length !== 1) throw new Error('Expected one local archive package');
    [name] = names;
  }
  if (typeof name !== 'string' || pluginPackageSpec(name)?.name !== name)
    throw new Error('Invalid local plugin package name');
  const installed = join(prefix, 'node_modules', name);
  if (directoryPackage) {
    await mkdir(dirname(installed), { recursive: true });
    await symlink(source, installed, 'junction');
  }
  const { hhPlugin } = directoryPackage ?? (await packageMetadata(installed));
  const allowed =
    hhPlugin?.permissions ?? (hhPlugin?.kind === 'channel' ? ['channel:register'] : []);
  const { registration } = await prepareExtension(tempDir, directory, name, undefined, allowed);
  return registration;
}

/** Source directories use the development catalog. Archives use the npm package loader. */
export async function createDevPluginCatalog(baseCatalogPath, sources) {
  const baseDir = dirname(resolve(baseCatalogPath));
  const catalog = JSON.parse(await readFile(baseCatalogPath, 'utf8'));
  for (const entry of catalog.plugins) {
    if (entry.module) {
      if (entry.module.startsWith('.') || isAbsolute(entry.module))
        entry.module = resolve(baseDir, entry.module);
    } else if (typeof entry.assets === 'string') {
      entry.assets = resolve(baseDir, entry.assets);
    }
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'hh-dev-plugins-'));
  const cleanup = () => rmSync(tempDir, { recursive: true, force: true });
  try {
    const plugins = [];
    const localIds = new Set();
    const seen = new Set(catalog.plugins.map((entry) => entry.manifest.id));
    for (const input of sources) {
      const source = resolve(input);
      const local = isPluginArchive(source) ? undefined : await loadLocalPluginDescriptor(source);
      let manifest;
      if (
        local &&
        !(local.descriptor.kind === 'channel' && typeof local.definition.configure !== 'function')
      ) {
        const entry = await catalogEntry(local);
        manifest = entry.manifest;
        catalog.plugins.push(entry);
      } else {
        const registration = await trialRegistration(tempDir, source, local?.pkg);
        manifest = registration.definition.manifest;
        plugins.push({ ...registration, developmentTrial: true });
      }
      if (seen.has(manifest.id))
        throw new Error(`Duplicate plugin id "${manifest.id}" from ${source}`);
      seen.add(manifest.id);
      localIds.add(manifest.id);
    }
    const catalogPath = join(tempDir, 'plugin-catalog.json');
    await writeFile(catalogPath, JSON.stringify(catalog, null, 2), { flag: 'wx', mode: 0o600 });
    return { catalogPath, plugins, localIds, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
