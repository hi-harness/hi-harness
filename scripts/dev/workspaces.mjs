import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));

// A Windows .cmd shim cannot be launched with spawnSync without a shell.
export function pnpmCommand(args) {
  if (process.platform !== 'win32') return ['pnpm', args];
  const cli = process.env.npm_execpath;
  if (!cli) throw new Error('Run the build through pnpm.');
  return /\.exe$/i.test(cli) ? [cli, args] : [process.execPath, [cli, ...args]];
}

export async function findWorkspaces() {
  const result = [];
  async function walk(directory) {
    // Standalone development extensions use their own dependency graph.
    if (directory === 'apps/native' || directory === 'plugins/extensions/dev') return;
    const entries = await readdir(path.join(root, directory), { withFileTypes: true });
    if (entries.some((entry) => entry.name === 'package.json')) {
      const manifest = JSON.parse(
        await readFile(path.join(root, directory, 'package.json'), 'utf8'),
      );
      result.push({ directory, manifest });
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        await walk(`${directory}/${entry.name}`);
      }
    }
  }
  for (const directory of ['apps', 'packages', 'plugins', 'distributions']) await walk(directory);
  return result.sort((a, b) => a.directory.localeCompare(b.directory));
}

export async function sourceFiles(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await sourceFiles(filename)));
    else if (/\.(?:tsx?|js)$/.test(entry.name)) result.push(filename);
  }
  return result;
}
