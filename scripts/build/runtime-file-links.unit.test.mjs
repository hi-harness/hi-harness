import assert from 'node:assert/strict';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detachRuntimeFileLinks } from './runtime-file-links.mjs';

test('a workspace rebuild cannot rewrite deployed Runtime files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-file-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const external = join(root, 'workspace');
  const source = join(external, 'source.js');
  const externalLink = join(external, 'other.js');
  const deployed = join(root, 'runtime');
  const packageDirectory = join(deployed, 'node_modules', 'fixture');
  const staged = join(packageDirectory, 'entry.js');
  const isolated = join(packageDirectory, 'isolated.js');
  const entryLink = join(deployed, 'external');
  await mkdir(external);
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(source, 'original', { mode: 0o755 });
  await link(source, externalLink);
  await link(source, staged);
  await writeFile(isolated, 'isolated');
  await symlink(external, entryLink, process.platform === 'win32' ? 'junction' : 'dir');
  const linkTarget = await readlink(entryLink);
  const isolatedBefore = await stat(isolated);
  const sourceBefore = await stat(source);

  await detachRuntimeFileLinks(deployed);
  await writeFile(source, 'rebuilt');

  assert.equal(await readFile(staged, 'utf8'), 'original');
  assert.equal(await readFile(externalLink, 'utf8'), 'rebuilt');
  assert.equal(await readlink(entryLink), linkTarget);
  const stagedAfter = await stat(staged);
  assert.equal(stagedAfter.mode & 0o777, sourceBefore.mode & 0o777);
  assert.equal((await stat(isolated)).ino, isolatedBefore.ino);
});
