import { spawnSync } from 'node:child_process';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { build } from 'esbuild';
import { distributionRoot, distribution } from '../dev/distribution.mjs';
import { root, findWorkspaces, pnpmCommand } from '../dev/workspaces.mjs';
import { auditDistribution } from './audit-distribution.mjs';

const output = resolve(process.argv[2] ?? join(root, '.runtime/products/runtime'));
const manifest = JSON.parse(await readFile(join(distributionRoot, 'package.json'), 'utf8'));
const base = join(root, '.runtime/runtime-build');
await mkdir(base, { recursive: true });
const stage = await mkdtemp(join(base, 'build-'));
const run = (program, args, env = process.env) => {
  if (program === 'pnpm') [program, args] = pnpmCommand(args);
  const result = spawnSync(program, args, { cwd: root, env, stdio: 'inherit' });
  if (result.status !== 0) throw result.error ?? new Error(program + ' failed: ' + result.status);
};
try {
  // Compile only the server and its distribution-selected code.
  run(process.execPath, ['scripts/build/harness-adapter.mjs', '--compile']);
  const projects = (await findWorkspaces()).filter(
    (w) =>
      Object.hasOwn(manifest.dependencies, w.manifest.name) && w.manifest.hhPlugin?.kind !== 'pet',
  );
  run('pnpm', ['exec', 'tsc', '-b', ...projects.map((w) => w.directory)]);
  run(process.execPath, ['scripts/build/runtime-assets.mjs']);
  const catalog = join(stage, 'plugin-catalog.json');
  run(process.execPath, ['scripts/build/plugin-catalog.mjs', '--runtime', catalog]);
  const adapter = join(stage, 'harness-adapter');
  run(process.execPath, ['scripts/build/harness-adapter.mjs', '--output', adapter]);
  const deployed = join(stage, 'runtime');
  if (process.platform === 'win32') {
    // MSIX payloads cannot contain pnpm junctions. Keep the existing hoisted Windows layout.
    run('pnpm', [
      '--dir',
      adapter,
      '--config.node-linker=hoisted',
      '--config.package-import-method=copy',
      'install',
      '--prod',
      '--ignore-workspace',
      '--no-frozen-lockfile',
      '--ignore-scripts',
    ]);
    run('pnpm', [
      '--filter',
      distribution.package,
      '--config.inject-workspace-packages=true',
      '--config.node-linker=hoisted',
      '--config.package-import-method=copy',
      'deploy',
      '--prod',
      deployed,
    ]);
    const packagedAdapter = join(deployed, 'node_modules/@hh/harness-adapter');
    await rm(packagedAdapter, { recursive: true });
    await rename(adapter, packagedAdapter);
    for (const directory of [packagedAdapter, deployed])
      for (const file of [
        'pnpm-lock.yaml',
        'node_modules/.pnpm/lock.yaml',
        'node_modules/.modules.yaml',
        'node_modules/.pnpm-workspace-state-v1.json',
      ])
        await rm(join(directory, file), { force: true });
    await cp(join(distributionRoot, 'package.json'), join(deployed, 'package.json'));
  } else {
    run(
      'pnpm',
      [
        '--filter',
        distribution.package,
        'deploy',
        '--prod',
        '--legacy',
        '--config.pnpmfile=scripts/build/deploy-adapter.cjs',
        '--config.package-import-method=copy',
        deployed,
      ],
      { ...process.env, HH_DEPLOY_ADAPTER_DIRECTORY: adapter },
    );
  }
  // Publish only the server entry and catalog, even after an earlier combined build.
  await rm(join(deployed, 'dist'), { recursive: true, force: true });
  await mkdir(join(deployed, 'dist'), { recursive: true });
  await build({
    entryPoints: [join(distributionRoot, 'src/runtime.ts'), join(distributionRoot, 'src/index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outdir: join(deployed, 'dist'),
  });
  run('pnpm', [
    'exec',
    'tsc',
    '--skipLibCheck',
    '--target',
    'ES2022',
    '--module',
    'NodeNext',
    '--declaration',
    '--emitDeclarationOnly',
    '--outDir',
    join(deployed, 'dist'),
    join(distributionRoot, 'src/index.ts'),
  ]);
  await cp(catalog, join(deployed, 'dist/plugin-catalog.json'));
  run(process.execPath, [
    'apps/runtime-service/scripts/build-plugins.mjs',
    join(deployed, 'harness-plugins'),
    '--entries-only',
  ]);
  const selfLink = join(deployed, 'node_modules/.pnpm/node_modules', distribution.package);
  if (process.platform !== 'win32' && (await lstat(selfLink)).isSymbolicLink()) {
    await unlink(selfLink);
    await symlink(relative(dirname(selfLink), deployed), selfLink);
  }
  if (process.platform === 'win32')
    await writeFile(
      join(deployed, 'hh-runtime.cmd'),
      '@echo off\r\nnode "%~dp0dist\\runtime.js" %*\r\n',
    );
  else
    await writeFile(
      join(deployed, 'hh-runtime'),
      '#!/bin/sh\nexec node "$(dirname "$0")/dist/runtime.js" "$@"\n',
      { mode: 0o755 },
    );
  await writeFile(join(deployed, '.hh-runtime-product'), '1\n');
  await auditDistribution(deployed, { excludeOfflineEmbedding: true });
  await mkdir(dirname(output), { recursive: true });
  const previous = await lstat(output).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (
    previous &&
    (!previous.isDirectory() ||
      (await readFile(join(output, '.hh-runtime-product'), 'utf8').catch(() => null)) !== '1\n')
  )
    throw Error('Destination already exists and is not a Runtime build: ' + output);
  const publication = await mkdtemp(join(dirname(output), '.hh-runtime-'));
  const incoming = join(publication, 'incoming');
  const backup = join(publication, 'previous');
  try {
    try {
      await rename(deployed, incoming);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      await cp(deployed, incoming, { recursive: true, verbatimSymlinks: true });
    }
    if (previous) await rename(output, backup);
    try {
      await rename(incoming, output);
    } catch (error) {
      if (previous) await rename(backup, output);
      throw error;
    }
    await rm(backup, { recursive: true, force: true });
  } finally {
    if (
      !(await lstat(backup).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      }))
    )
      await rm(publication, { recursive: true, force: true });
  }
  console.info('Runtime product: ' + output);
} finally {
  await rm(stage, { recursive: true, force: true });
}
