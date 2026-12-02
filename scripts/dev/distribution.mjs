import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { root } from './workspaces.mjs';

// Build/development selection, never accepted from product requests.
export const distributionFile = resolve(
  root,
  process.env.HH_DISTRIBUTION_FILE ?? 'distribution.json',
);
export const distribution = JSON.parse(await readFile(distributionFile, 'utf8'));
export const distributionRoot = join(root, distribution.directory);
export const desktopConfigRoot = join(root, distribution.desktopConfigDirectory ?? 'config');
process.env.HH_PLUGIN_CATALOG ??= join(distributionRoot, 'dist/plugin-catalog.json');
