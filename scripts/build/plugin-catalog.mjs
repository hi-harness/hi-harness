import { readFile, writeFile, cp, readdir, realpath, rm, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { distributionRoot } from '../dev/distribution.mjs';
import { prepareDefaultPet, readEditionPet } from './desktop-assets.mjs';

const runtimeOnly = process.argv[2] === '--runtime';

const app = distributionRoot;
const output = runtimeOnly ? process.argv[3] : join(app, 'dist/plugin-catalog.json');
const composition = JSON.parse(await readFile(join(app, 'plugin-packages.json'), 'utf8'));
const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));
if (pkg.hhPrepareAssets) await import(pathToFileURL(join(app, pkg.hhPrepareAssets)).href);
const plugins = [];
for (const entry of composition.packages) {
  const root = join(app, 'node_modules', entry.module);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (entry.kind === 'pet') {
    plugins.push(await readEditionPet(entry));
    continue;
  }
  const declaredUi = pkg.hhPlugin?.ui;
  const ui =
    declaredUi?.ownerExport && declaredUi.ownerExport !== entry.export ? undefined : declaredUi;
  const main = join(root, pkg.exports['.'].import);
  const module = await import(pathToFileURL(main).href);
  const values = Array.isArray(module[entry.export])
    ? module[entry.export]
    : [module[entry.export]];
  for (const value of values) {
    const manifest = structuredClone(entry.manifest ? module[entry.manifest] : value.manifest);
    if (!manifest) throw new Error('Missing plugin manifest: ' + entry.module);
    if (ui) {
      await rm(join(dirname(main), 'ui'), { recursive: true, force: true });
      await cp(join(root, 'ui'), join(dirname(main), 'ui'), { recursive: true });
      const output = join(dirname(main), 'ui');
      if (ui.bundleDesktop) {
        if (
          !/^[a-zA-Z0-9_-]+\.tsx$/.test(ui.bundleDesktop) ||
          !/^[a-zA-Z0-9_-]+\.js$/.test(ui.entries.desktop)
        )
          throw Error('Invalid desktop bundle entry');
        await build({
          entryPoints: [join(root, 'ui-src', ui.bundleDesktop)],
          outfile: join(output, ui.entries.desktop),
          format: 'esm',
          bundle: true,
          platform: 'browser',
          jsx: 'automatic',
          target: 'es2022',
          minify: true,
          define: { 'process.env.NODE_ENV': '"production"' },
        });
      }
      for (const filename of ui.promptModules ?? []) {
        if (!/^[a-z0-9-]+\.v[0-9.]+\.md$/.test(filename) || !/^[a-z][a-z0-9-]*$/.test(manifest.id))
          throw Error('Invalid private prompt module');
        const source = join(root, 'prompts', filename);
        const prompt = (await readFile(source, 'utf8')).trim();
        await writeFile(
          join(output, filename.replace(/\.md$/, '.js')),
          'export default ' + JSON.stringify(prompt) + ';\n',
          { flag: 'wx' },
        );
      }
      const files = [];
      async function collect(directory, prefix = '') {
        for (const item of await readdir(directory, { withFileTypes: true })) {
          const name = prefix + item.name;
          if (item.isDirectory()) await collect(join(directory, item.name), name + '/');
          else if (item.isFile()) {
            const bytes = await readFile(join(directory, item.name));
            files.push({ path: name, sha256: createHash('sha256').update(bytes).digest('hex') });
          } else throw new Error('Plugin UI assets must be regular files');
        }
      }
      await collect(output);
      files.sort((a, b) => a.path.localeCompare(b.path));
      const {
        ownerExport: _ownerExport,
        bundleDesktop: _bundleDesktop,
        promptModules: _promptModules,
        ...definition
      } = ui;
      manifest.ui = { ...definition, files };
    }
    plugins.push({
      manifest,
      module:
        '../node_modules/' + entry.module + '/' + pkg.exports['.'].import.replace(/^\.\//, ''),
      export: entry.export,
      ...(manifest.kind === 'channel' ? { configurationKey: value.id } : {}),
      ...(manifest.kind === 'channel' && value.configurationOptional
        ? { configurationOptional: true }
        : {}),
      ...(manifest.kind === 'channel' && value.desktop ? { desktopSetup: true } : {}),
      ...(manifest.kind === 'decision' && value.desktop ? { desktopDecision: value.desktop } : {}),
      ...(entry.defaults ? { defaults: entry.defaults } : {}),
      ...(entry.grants ? { grants: entry.grants } : {}),
      ...(entry.storageCollections ? { storageCollections: entry.storageCollections } : {}),
      ...(ui ? { assets: './ui' } : {}),
    });
  }
}
if (new Set(plugins.map((entry) => entry.manifest.id)).size !== plugins.length)
  throw new Error('Duplicate installed plugin ID');
if (
  (!runtimeOnly || composition.desktop?.defaultPetId) &&
  !plugins.some(
    (entry) =>
      entry.manifest.kind === 'pet' && entry.manifest.id === composition.desktop?.defaultPetId,
  )
)
  throw new Error('Distribution must select a valid default Pet');
await writeFile(
  output,
  JSON.stringify({ version: 1, desktop: composition.desktop, plugins }, null, 2) + '\n',
);
console.info('Installed plugin catalog built: ' + plugins.length);

if (!runtimeOnly) {
  const service = join(app, 'node_modules/@hh/runtime-service/dist');
  await mkdir(service, { recursive: true });
  await writeFile(
    join(service, 'bundled-plugin-catalog.txt'),
    relative(await realpath(service), output).replaceAll('\\', '/') + '\n',
  );
  await prepareDefaultPet(plugins);
}
