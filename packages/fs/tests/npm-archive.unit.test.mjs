import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { create } from 'tar';
import { readNpmArchive } from '../dist/index.js';

test('archive readers can tighten the byte and file budgets without counting directories as files', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-npm-limits-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, 'archive.tgz');
  await mkdir(join(cwd, 'ui'));
  await writeFile(join(cwd, 'ui', 'view.js'), 'abc');
  await writeFile(join(cwd, 'entry.js'), 'de');
  await create({ file, cwd, gzip: true, prefix: 'package' }, ['ui', 'entry.js']);
  const entries = await readNpmArchive(file, { maxFiles: 2, maxBytes: 5 });
  assert.deepEqual(
    entries,
    new Map([
      ['ui/view.js', Buffer.from('abc')],
      ['entry.js', Buffer.from('de')],
    ]),
  );
  await assert.rejects(readNpmArchive(file, { maxFiles: 1, maxBytes: 5 }), /validation limits/);
  await assert.rejects(readNpmArchive(file, { maxFiles: 2, maxBytes: 4 }), /validation limits/);

  // A failure at the second header must stop parsing before the invalid duplicate at the end.
  await create({ file, cwd, gzip: true, prefix: 'package' }, [
    'ui/view.js',
    'entry.js',
    'entry.js',
  ]);
  await assert.rejects(readNpmArchive(file, { maxFiles: 1, maxBytes: 5 }), /validation limits/);
  await assert.rejects(readNpmArchive(file), /Invalid or duplicate/);
});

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
