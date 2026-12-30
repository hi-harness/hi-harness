import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const bytes = (value) => JSON.stringify(value, null, 2) + '\n';
export const write = (file, value) => writeFile(file, bytes(value), { mode: 0o600, flag: 'wx' });
export const read = async (file) => JSON.parse(await readFile(file, 'utf8'));

export async function confined(directory, ref) {
  const base = await realpath(directory);
  const path = resolve(base, ref);
  assert.ok(
    path.startsWith(base + sep) && (await realpath(path)) === path,
    'Invalid or linked path: ' + ref,
  );
  return path;
}

// Reference only installed modules. Archives and dataset paths never provide executable code.
export async function moduleRef(group, name, sha) {
  assert.match(name, /^[a-z][a-z0-9-]*$/);
  const path = await confined(join(root, group), name + '.mjs');
  const hash = digest(await readFile(path));
  if (sha !== undefined) assert.equal(hash, sha, 'Module changed: ' + name);
  return { path, hash };
}

// Pin the local runner, including helpers imported by dynamically loaded modules.
// Package builds and remote providers remain outside this source inventory.
export async function codeHashes(base = root) {
  const files = ['run.mjs'];
  for (const group of ['core', 'trajectories', 'adapters', 'environments', 'graders']) {
    const names = await readdir(join(base, group), { recursive: true });
    for (const name of names)
      if (name.endsWith('.mjs')) files.push(group + '/' + name.split(sep).join('/'));
  }
  const entries = await Promise.all(
    files.sort().map(async (name) => [name, digest(await readFile(await confined(base, name)))]),
  );
  return Object.fromEntries(entries);
}
