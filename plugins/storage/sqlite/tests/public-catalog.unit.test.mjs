import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadInstalledPlugins } from '@hh/plugin-sdk';
import * as installedSqlite from '@hh/storage-sqlite';
import { testDirectory } from '../../../../tests/support/test-directory.mjs';

test('the public catalog loads only SQLite v2 and exposes only its plugin factory', async () => {
  const source = new URL('../../../../distributions/public/plugin-packages.json', import.meta.url);
  const { packages } = JSON.parse(await readFile(source, 'utf8'));
  const selected = packages.filter(({ module }) => module === '@hh/storage-sqlite');
  assert.deepEqual(selected, [{ module: '@hh/storage-sqlite', export: 'sqliteStoragePlugin' }]);
  assert.deepEqual(Object.keys(installedSqlite), ['sqliteStoragePlugin']);

  const directory = await testDirectory('public-storage-catalog-');
  const catalog = join(directory, 'plugin-catalog.json');
  await writeFile(
    catalog,
    JSON.stringify({
      version: 1,
      plugins: [{ ...selected[0], manifest: installedSqlite.sqliteStoragePlugin.manifest }],
    }),
  );

  const installed = await loadInstalledPlugins(catalog, import.meta.resolve);
  const formats = await installed.storages();
  assert.deepEqual(
    formats.map(({ type, format, formatVersion }) => ({ type, format, formatVersion })),
    [{ type: 'standard', format: 'sqlite', formatVersion: 2 }],
  );
});
