import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { create } from 'tar';
import { readNpmArchive } from '../dist/index.js';

test('npm archive inspection rejects non-package, duplicate, oversized and corrupt entries', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-npm-archive-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, 'archive.tgz');
  const pack = (prefix, entries) => create({ file, cwd, gzip: { level: 1 }, prefix }, entries);
  await writeFile(join(cwd, 'file.js'), 'export default {}');
  await pack('outside', ['file.js']);
  await assert.rejects(readNpmArchive(file), /Invalid or duplicate/);
  await pack('package', ['file.js', 'file.js']);
  await assert.rejects(readNpmArchive(file), /Invalid or duplicate/);
  await writeFile(join(cwd, 'file.js'), Buffer.alloc(8 * 1024 * 1024 + 1));
  await pack('package', ['file.js']);
  await assert.rejects(readNpmArchive(file), /validation limits/);
  await writeFile(file, 'not a tarball');
  await assert.rejects(readNpmArchive(file));
});
