import { isBuiltin } from 'node:module';
import { matchesGlob, posix, resolve } from 'node:path';
import { readNpmArchive, readPackageAsset } from '@hi-harness/fs';
import { checkAuthorDependencies } from './author-boundary.js';
import { checkPermissions, inspectPluginPackage, inspectServerManifest } from './loader.js';
import { pluginRuntimeApiVersion } from './runtime-compatibility.js';
import { parseModule, staticManifest } from './static-entry.js';

export { parseModule, staticManifest };

export async function createPluginProject(name: string) {
  const { createPluginProject } = await import('./create.js');
  return createPluginProject(name);
}

function checkFiles(files: unknown, path: string) {
  if (files === undefined) return;
  if (!Array.isArray(files) || files.some((pattern) => typeof pattern !== 'string'))
    throw new Error('Expected package.json files to be an array of patterns');
  const parts = path.split('/');
  let included = false;
  for (const pattern of files) {
    const glob = pattern.replace(/^!?(?:\.\/)?/, '').replace(/\/$/, '');
    if (parts.some((_, i) => matchesGlob(parts.slice(0, i + 1).join('/'), glob)))
      included = !pattern.startsWith('!');
  }
  if (!included) throw new Error('package.json files excludes ' + path);
}

/** Preflight the built files, without installing dependencies or loading the submitted code. */
export async function validatePluginPackage(input: string) {
  const root = resolve(input);
  const archive = root.endsWith('.tgz') ? await readNpmArchive(root) : undefined;
  return validatePluginFiles(
    (path) => (archive ? Promise.resolve(archive.get(path)) : readPackageAsset(root, path)),
    { directory: !archive },
  );
}

/** The desktop shares the offline CLI checks and executes only self-contained, reviewed files. */
export async function validatePluginFiles(
  load: (path: string) => Promise<Uint8Array | undefined>,
  options: { directory: boolean; trial?: boolean },
) {
  const checked = new Set<string>();
  const warnings = new Set<string>();
  async function read(path: string) {
    const bytes = await load(path);
    if (!bytes) throw new Error('Missing npm archive file: ' + path);
    checked.add(path);
    return bytes;
  }
  const { raw, metadata, policy, bytes } = await inspectPluginPackage(read);
  const deps = checkAuthorDependencies(raw);
  const {
    name,
    version,
    hhPlugin: { entry, export: key, ui, kind, runtimeApi },
  } = metadata;
  const permissions = [...(policy.permissions ?? [])];
  if (
    kind === 'channel' &&
    (permissions.length !== 1 || permissions[0] !== 'channel:register' || policy.schemaVersion)
  )
    throw new Error('Invalid channel permissions');
  if (kind === 'extension' && permissions.includes('channel:register'))
    throw new Error('Invalid extension permissions');

  const pending = new Set([
    entry,
    ...(ui?.files ?? []).filter((f) => f.path.endsWith('.js')).map((f) => 'ui/' + f.path),
  ]);
  let pluginId: string | undefined;
  let size = 0;
  for (const filename of pending) {
    const data = filename === entry ? bytes : await read(filename);
    size += data.length;
    if (pending.size > 4096 || size > 64 * 1024 * 1024)
      throw new Error('Plugin exceeds validation limits');
    if (filename.endsWith('.json')) {
      JSON.parse(new TextDecoder().decode(data));
      continue;
    }
    const { program, imports, computed } = parseModule(new TextDecoder().decode(data), filename);
    if (computed) warnings.add('Computed imports require a runtime check: ' + filename);
    for (const specifier of imports) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const target = posix.join(posix.dirname(filename), specifier);
        if (
          target.startsWith('../') ||
          target === '..' ||
          target.includes('\\') ||
          target.split('/').includes('node_modules')
        )
          throw new Error('Import escapes the plugin: ' + specifier);
        if (filename.startsWith('ui/') && !ui?.files.some((file) => 'ui/' + file.path === target))
          throw new Error('Undeclared UI import: ' + target);
        pending.add(target);
      } else if (!isBuiltin(specifier)) {
        if (options.trial)
          throw new Error('Bundle runtime dependencies before starting a local trial');
        const dependency = specifier
          .split('/')
          .slice(0, specifier.startsWith('@') ? 2 : 1)
          .join('/');
        if (!deps.has(dependency)) throw new Error('Undeclared runtime dependency: ' + specifier);
      }
    }
    if (filename !== entry) continue;
    const value = staticManifest(program, key);
    if (value === undefined) {
      warnings.add('Dynamic definition: verify the manifest and grants in a local trial.');
    } else {
      const manifest = inspectServerManifest(value, kind, version);
      checkPermissions({ manifest, ...policy });
      if (options.trial)
        for (const capability of manifest.capabilities ?? [])
          if (capability !== 'storage:intercept' && !permissions.includes(capability))
            permissions.push(capability);
      pluginId = manifest.id;
    }
  }
  if (options.directory) {
    for (const file of checked) if (file !== 'package.json') checkFiles(raw.files, file);
  }
  return {
    valid: true,
    name,
    version,
    kind,
    entry,
    pluginId,
    permissions,
    runtimeApi,
    runtimeApiVersion: pluginRuntimeApiVersion,
    uiFiles: ui?.files.length ?? 0,
    checkedFiles: checked.size,
    warnings: [...warnings],
  };
}
