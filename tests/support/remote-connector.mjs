import assert from 'node:assert/strict';
import { cp, mkdir, readFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export async function connectorPackage(direct) {
  const source = resolve('hub', direct ? 'direct-plugin' : 'plugin');
  const pkg = JSON.parse(await readFile(join(source, 'package.json')));
  async function installPluginPackage(spec, target) {
    assert.equal(spec, pkg.name);
    const root = join(target, 'node_modules', pkg.name);
    await mkdir(root, { recursive: true });
    for (const file of ['package.json', ...pkg.files])
      await cp(join(source, file), join(root, file), { recursive: true });
    // Both standalone connectors pin the same packages as Desktop. Use the frozen
    // workspace install so a clean checkout needs no per-connector npm install.
    const desktopPackages = resolve('apps/desktop/node_modules');
    await mkdir(join(root, 'node_modules'));
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      const dependency = join(desktopPackages, name);
      assert.equal(JSON.parse(await readFile(join(dependency, 'package.json'))).version, version);
      await symlink(dependency, join(root, 'node_modules', name), 'junction');
    }
  }
  return { pkg, installPluginPackage };
}
