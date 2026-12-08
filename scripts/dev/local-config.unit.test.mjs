import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const macOS = { skip: process.platform !== 'darwin' };

async function checkout(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-local-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, 'scripts/dev');
  await mkdir(scripts, { recursive: true });
  for (const file of ['local-config.mjs', 'distribution.mjs', 'workspaces.mjs']) {
    await copyFile(new URL(file, import.meta.url), join(scripts, file));
  }
  await writeFile(join(root, 'distribution.json'), '{"directory":"distributions/public"}');
  return root;
}

function initialize(root) {
  return exec(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import { prepareLocalConfig } from "./scripts/dev/local-config.mjs"; await prepareLocalConfig();',
    ],
    { cwd: root, env: {} },
  );
}

const ingestionPath = '.runtime/local-ingestion.json';

test('restores the missing default ingestion file without rewriting hh.json', macOS, async (t) => {
  const root = await checkout(t);
  const mainPath = join(root, 'hh.json');
  const savedConfig = JSON.stringify({
    version: 1,
    storage: { dataRoot: 'custom-data' },
    ingestionConfigPath: ingestionPath,
  });
  await writeFile(mainPath, savedConfig);

  await initialize(root);

  assert.equal(await readFile(mainPath, 'utf8'), savedConfig);
  const file = join(root, ingestionPath);
  const ingestion = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(ingestion.captureOnly, true);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('leaves a custom ingestion configuration path alone', macOS, async (t) => {
  const root = await checkout(t);
  const mainPath = join(root, 'hh.json');
  const savedConfig = '{"version":1,"ingestionConfigPath":"custom-ingestion.json"}';
  await writeFile(mainPath, savedConfig);

  await initialize(root);

  assert.equal(await readFile(mainPath, 'utf8'), savedConfig);
  await assert.rejects(stat(join(root, 'custom-ingestion.json')), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, ingestionPath)), { code: 'ENOENT' });
});

test(
  'completes initialization without replacing an existing ingestion configuration',
  macOS,
  async (t) => {
    const root = await checkout(t);
    await mkdir(join(root, '.runtime'));
    const saved = '{"captureOnly":false,"dingtalk":{"directory":"custom"}}\n';
    await writeFile(join(root, ingestionPath), saved);

    await initialize(root);

    assert.equal(await readFile(join(root, ingestionPath), 'utf8'), saved);
    const config = JSON.parse(await readFile(join(root, 'hh.json'), 'utf8'));
    assert.equal(config.ingestionConfigPath, ingestionPath);
  },
);

test(
  'concurrent initialization publishes complete private configuration files',
  macOS,
  async (t) => {
    const root = await checkout(t);

    await Promise.all(Array.from({ length: 8 }, () => initialize(root)));

    const config = JSON.parse(await readFile(join(root, 'hh.json'), 'utf8'));
    assert.equal(config.ingestionConfigPath, ingestionPath);
    const ingestion = JSON.parse(await readFile(join(root, ingestionPath), 'utf8'));
    assert.equal(ingestion.captureOnly, true);
    for (const file of ['hh.json', ingestionPath]) {
      assert.equal((await stat(join(root, file))).mode & 0o777, 0o600);
    }
  },
);
