import { cp, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { build } from 'esbuild';
import { distributionRoot } from '../dev/distribution.mjs';
import { root } from '../dev/workspaces.mjs';
import { readEditionPet } from './desktop-assets.mjs';

/** Add the launch host and the selected Pet assets to an already deployed Runtime. */
export async function installLocalHost(product) {
  const source = join(root, 'distributions/local-host');
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const modules = join(product, 'node_modules');
  const host = join(modules, manifest.name);
  await mkdir(host, { recursive: true });
  await cp(join(source, 'dist'), join(host, 'dist'), { recursive: true });
  await cp(join(source, 'package.json'), join(host, 'package.json'));
  const runtime = await realpath(join(modules, '@hh/runtime-service'));
  // Both processes use the production libraries already selected for this Runtime.
  if (dirname(dirname(runtime)) !== modules)
    await symlink(relative(host, dirname(dirname(runtime))), join(host, 'node_modules'));
  await build({
    entryPoints: [join(distributionRoot, 'src/desktop.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    outfile: join(product, 'dist/desktop.js'),
  });
  const catalogFile = join(product, 'dist/plugin-catalog.json');
  const catalog = JSON.parse(await readFile(catalogFile, 'utf8'));
  const composition = JSON.parse(
    await readFile(join(distributionRoot, 'plugin-packages.json'), 'utf8'),
  );
  const additional = [manifest.name];
  for (const entry of composition.packages.filter((item) => item.kind === 'pet')) {
    const pet = await readEditionPet(entry);
    const packageRoot = join(distributionRoot, 'node_modules', entry.module);
    const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    const destination = join(modules, entry.module);
    for (const asset of [
      'package.json',
      pkg.exports[entry.manifestExport].slice(2),
      ...pet.files.map((file) => file.path),
    ]) {
      await mkdir(dirname(join(destination, asset)), { recursive: true });
      await cp(join(packageRoot, asset), join(destination, asset));
    }
    if (!catalog.plugins.some((plugin) => plugin.manifest.id === pet.manifest.id))
      catalog.plugins.push(pet);
    additional.push(entry.module);
  }
  catalog.desktop = composition.desktop;
  await writeFile(catalogFile, JSON.stringify(catalog, null, 2) + '\n');
  return additional;
}
