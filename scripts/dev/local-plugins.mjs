import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
      if (!next || next.startsWith('--')) throw new Error('Usage: --local-plugin <directory>');
      directories.push(next);
    } else if (arg.startsWith('--local-plugin=')) {
      const value = arg.slice('--local-plugin='.length).trim();
      if (!value) throw new Error('Usage: --local-plugin=<directory>');
      directories.push(value);
    } else {
      remainingArgs.push(arg);
    }
  }
  const unique = [...new Set(directories.map((dir) => resolve(dir)))];
  return { directories: unique, remainingArgs };
}

async function resolveAssetDigest(assetsRoot, assetPath) {
  if (
    typeof assetPath !== 'string' ||
    !assetPath ||
    isAbsolute(assetPath) ||
    assetPath.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    throw new Error(`Invalid local plugin UI asset path: ${String(assetPath)}`);
  const rootReal = await realpath(assetsRoot);
  const targetReal = await realpath(resolve(rootReal, assetPath));
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep))
    throw new Error(`Local plugin UI asset escapes assets root: ${assetPath}`);
  const bytes = await readFile(targetReal);
  return {
    path: assetPath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function loadLocalPluginDescriptor(dir) {
  const pluginDir = resolve(dir);
  const pkg = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'));
  const descriptor = pkg.hhPlugin;
  if (!descriptor || typeof descriptor !== 'object')
    throw new Error(`Local plugin ${pluginDir} is missing package.json "hhPlugin" metadata`);
  const entryPath = resolve(pluginDir, descriptor.entry ?? './extension.mjs');
  const exportName = descriptor.export ?? 'default';
  const loaded = await import(pathToFileURL(entryPath).href);
  const definition = loaded[exportName];
  if (!definition?.manifest?.id)
    throw new Error(`Local plugin ${entryPath} does not export "${exportName}" with a manifest`);
  return { pluginDir, descriptor, entryPath, exportName, definition };
}

/** Resolve manifest IDs for explicitly requested local development plugins. */
export async function resolveLocalPluginIds(directories) {
  const ids = [];
  for (const dir of directories) {
    const { definition } = await loadLocalPluginDescriptor(dir);
    ids.push(definition.manifest.id);
  }
  return ids;
}

/** Build a merged temporary plugin catalog with explicitly enabled local development plugins. */
export async function createDevPluginCatalog(baseCatalogPath, directories) {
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

  const seenIds = new Set(catalog.plugins.map((entry) => entry.manifest.id));
  for (const dir of directories) {
    const { pluginDir, descriptor, entryPath, exportName, definition } =
      await loadLocalPluginDescriptor(dir);
    if (seenIds.has(definition.manifest.id))
      throw new Error(`Duplicate plugin id "${definition.manifest.id}" from ${pluginDir}`);
    seenIds.add(definition.manifest.id);

    let ui;
    let assets;
    if (descriptor.ui) {
      const assetsDir = resolve(pluginDir, './ui');
      const files = [];
      for (const file of descriptor.ui.files ?? []) {
        const assetPath = typeof file === 'string' ? file : file?.path;
        files.push(await resolveAssetDigest(assetsDir, assetPath));
      }
      ui = {
        ...descriptor.ui,
        files,
      };
      assets = relative(dirname(entryPath), assetsDir).replaceAll('\\', '/') || '.';
      if (!assets.startsWith('.') && !isAbsolute(assets)) assets = './' + assets;
    }

    const storageCollections = (descriptor.permissions ?? [])
      .filter(
        (permission) =>
          typeof permission === 'string' && permission.startsWith('storage:intercept:'),
      )
      .map((permission) => permission.slice('storage:intercept:'.length));

    catalog.plugins.push({
      manifest: {
        ...definition.manifest,
        ...(ui ? { ui } : {}),
      },
      ...(assets ? { assets } : {}),
      module: entryPath,
      export: exportName,
      grants: definition.manifest.capabilities ?? [],
      ...(storageCollections.length > 0 ? { storageCollections } : {}),
    });
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'hh-dev-plugins-'));
  const catalogPath = join(tempDir, 'plugin-catalog.json');
  await writeFile(catalogPath, JSON.stringify(catalog, null, 2), { flag: 'wx', mode: 0o600 });
  const cleanup = () => rmSync(tempDir, { recursive: true, force: true });
  return { catalogPath, cleanup };
}
