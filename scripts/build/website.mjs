import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { root } from '../dev/workspaces.mjs';

const website = path.join(root, 'apps/website');
await mkdir(path.join(website, 'dist/debug'), { recursive: true });
await build({
  entryPoints: [path.join(website, 'src/debug.ts')],
  outfile: path.join(website, 'dist/debug/debug.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  sourcemap: true,
});
await copyFile(path.join(website, 'src/debug.html'), path.join(website, 'dist/debug/index.html'));
await copyFile(path.join(website, 'src/debug.css'), path.join(website, 'dist/debug/debug.css'));
console.info('Website developer console built');
