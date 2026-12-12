import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, cp, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pnpmCommand } from '../../scripts/dev/workspaces.mjs';
import { runtime, token } from '../support/npm-runtime.mjs';
import { testDirectory } from '../support/test-directory.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../packages/client-sdk/dist/cli.js', import.meta.url));
function commands(cwd, service) {
  return async (...args) => {
    const env = {
      ...process.env,
      HH_URL: service?.url ?? '',
      HH_API_TOKEN: service ? token : '',
      HH_AGENT_ID: 'default',
    };
    const { stdout } = await exec(process.execPath, [cli, 'plugin', ...args], { cwd, env });
    return JSON.parse(stdout);
  };
}

test('create refuses unsafe names and never overwrites existing directories, files or links', async () => {
  const root = await testDirectory('hh-create-safety-');
  const run = commands(root);
  for (const input of ['../escape', '@bad/../demo', 'demo@1.0.0', 'invalid.id', '--force'])
    await assert.rejects(run('create', input), /Expected an optional npm scope/);
  await mkdir(join(root, 'existing'));
  await writeFile(join(root, 'taken'), 'keep');
  await symlink(join(root, 'existing'), join(root, 'link'), 'junction');
  for (const name of ['existing', 'taken', 'link'])
    await assert.rejects(run('create', name), /EEXIST/);
  assert.deepEqual(await readdir(join(root, 'existing')), []);
  assert.equal(await readFile(join(root, 'taken'), 'utf8'), 'keep');
});

test('an offline project includes a working test, UI integrity rebuild and valid npm archive', async () => {
  const root = await testDirectory('hh-create-');
  const project = join(root, 'demo-panel');
  const result = await commands(root)('create', '@example/demo-panel');
  assert.equal(result.pluginId, 'demo-panel');
  assert.equal(result.name, '@example/demo-panel');
  const run = commands(project);
  const first = await run('validate');
  assert.deepEqual(first.warnings, []);
  assert.equal(first.uiFiles, 1);
  assert.equal(first.pluginId, result.pluginId);
  assert.equal(first.version, result.version);
  await exec(process.execPath, ['--test'], { cwd: project });
  await appendFile(join(project, 'ui/index.js'), '\n// changed\n');
  await assert.rejects(run('validate'), /integrity/);
  await exec(process.execPath, ['build.mjs'], { cwd: project });
  const [cmd, args] = pnpmCommand(['pack', '--pack-destination', root]);
  await exec(cmd, args, { cwd: project });
  assert.deepEqual(
    await run('validate', join(root, 'example-demo-panel-' + result.version + '.tgz')),
    first,
  );
});

test('CLI manages the generated extension by exact ID without printing private configuration', async (t) => {
  const root = await testDirectory('hh-cli-');
  const name = '@example/example-panel';
  const { pluginId: id } = await commands(root)('create', name);
  const service = await runtime(t, async (spec, target) => {
    assert.equal(spec, name);
    await cp(join(root, id), join(target, 'node_modules', spec), { recursive: true });
  });
  const run = commands(root, service);
  const chat = service.chat();
  await chat.installPlugin(name);
  const page = async () =>
    (await chat.pluginUi('desktop')).items.find((item) => item.pluginId === id);
  assert.equal((await page()).definition.entry, 'index.js');
  for (const args of [
    ['info', name],
    ['list', 'extra'],
    ['disable', '../id'],
    ['enable', id, 'other'],
  ])
    await assert.rejects(run(...args), /Usage: hh plugin/);
  await assert.rejects(run('info', 'missing-plugin'), /Plugin not found/);
  assert.equal((await run('disable', id)).desiredEnabled, false);
  assert.equal(await page(), undefined);
  await chat.configurePlugin(id, { message: 'Hello again', key: 'private-value' });
  const enabled = await run('enable', id);
  assert.equal(enabled.state, 'enabled');
  assert.deepEqual(await chat.pluginRequest(id, 'GET', '/greeting'), { message: 'Hello again' });
  const listed = (await run('list')).find((item) => item.id === id);
  assert.deepEqual(listed, enabled);
  assert.equal(listed.source, 'npm');
  assert.equal(listed.packageName, name);
  const details = await run('info', id);
  assert.equal(details.id, id);
  assert.deepEqual(details.grants, ['http:register']);
  assert.deepEqual(details.permissions, ['http:register']);
  assert.deepEqual(details.history, []);
  assert.ok(details.runtimeApi);
  assert.ok(details.diagnostics.some(({ event }) => event === 'activate'));
  const disabled = await run('disable', id);
  assert.doesNotMatch(
    JSON.stringify([enabled, listed, details, disabled]),
    /private-value|Hello again|"config":/,
  );
  await chat.revokePluginPermissions(id, ['http:register']);
  await service.restart();
  const revoked = await run('info', id);
  assert.equal(revoked.desiredEnabled, false);
  assert.deepEqual(revoked.grants, []);
  assert.deepEqual(revoked.revoked, ['http:register']);
  await assert.rejects(run('enable', id), /403 forbidden/);
  assert.equal(await page(), undefined);
});
