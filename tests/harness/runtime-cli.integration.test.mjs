import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createManagedHarnesses } from '../../apps/runtime-service/dist/launch/managed-harnesses.js';
import { piInstallations } from '../fixtures/pi-cli.mjs';
import { hh } from '../support/hh-cli.mjs';
import { testDirectory } from '../support/test-directory.mjs';

async function fixture(t) {
  const root = await testDirectory('hh-runtime-cli-');
  const runtimeConfigPath = join(root, 'runtime.json');
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({
      profiles: [
        { kind: 'pi', profileId: 'test-pi', cwd: root },
        { kind: 'antigravity', profileId: 'test-agy', cwd: root },
        { kind: 'antigravity', profileId: 'pinned-agy', cwd: root, command: join(root, 'agy') },
        {
          kind: 'opencode',
          profileId: 'remote-opencode',
          scope: { tenantId: 'test', accountId: 'member', agentId: 'default' },
          baseUrl: 'http://127.0.0.1:9800',
          directory: root,
        },
      ],
    }),
  );
  const token = randomUUID();
  const memberToken = randomUUID();
  const installs = [];
  const service = await startRuntimeService(
    readConfig(
      {},
      {
        version: 1,
        runtimeConfigPath,
        gateway: { port: 0 },
        storage: { dataRoot: root },
        logLevel: 'silent',
        agent: { config: { workspaceRoot: join(root, 'agents') } },
        accounts: [
          { tenantId: 'test', accountId: 'owner', token, manageHarnesses: true },
          { tenantId: 'test', accountId: 'member', token: memberToken, manageHarnesses: false },
        ],
      },
    ),
    {
      harnessInstallations: {
        async discover(kind) {
          if (kind === 'workbuddy')
            return { command: join(root, kind), args: [], version: '1.0.0' };
          return piInstallations.discover(kind);
        },
        async install(kind) {
          installs.push(kind);
          return { command: join(root, kind), args: [], version: '1.2.3' };
        },
      },
      async connectManagedHarness(_runtimes, scope, kind) {
        return [scope.accountId, scope.agentId, kind].join('-');
      },
    },
  );
  t.after(() => service.stop());
  const run = (args, options) => hh(service.url, token, args, options);
  return {
    root,
    localRuntimes: service.localRuntimes,
    run,
    installs,
    member: (args) => hh(service.url, memberToken, args),
  };
}

test('hh directs new users to the service connection file without revealing provided credentials', async () => {
  const token = randomUUID();
  await assert.rejects(
    hh('', token, ['setup']),
    (error) =>
      error.code === 1 &&
      !error.stdout &&
      error.stderr.includes('HH_URL is required') &&
      error.stderr.includes('desktop-connection.json') &&
      error.stderr.includes('hh status') &&
      !error.stderr.includes(token),
  );
  await assert.rejects(
    hh('http://127.0.0.1', '', ['status']),
    /HH_API_TOKEN is required.*gateway-token/s,
  );
});

test('hh runtime install checks access and connect reports the account-scoped profile without switching main', async (t) => {
  const { run, installs, member } = await fixture(t);
  const main = (await run(['status'])).main;
  const directory = await run(['runtime', 'list']);
  assert.equal(directory.canManage, true);
  const pi = directory.items.find((item) => item.profileId === 'test-pi');
  assert.equal(pi.installed, true);
  assert.equal(pi.availability, 'unchecked');
  assert.equal(pi.check, 'hh runtime models test-pi');
  const agy = directory.items.find((item) => item.profileId === 'test-agy');
  assert.equal(agy.availability, 'not_installed');
  assert.match(agy.hint, /agy.*Runtime Service PATH/);
  await assert.rejects(member(['runtime', 'install', 'opencode']), /cannot install/);
  assert.equal((await run(['runtime', 'install', 'pi'])).status, 'already_installed');
  assert.equal(directory.installations.find((item) => item.kind === 'workbuddy').installed, true);
  assert.equal((await run(['runtime', 'install', 'workbuddy'])).version, '1.2.3');
  assert.equal((await run(['runtime', 'install', 'opencode'])).version, '1.2.3');
  assert.deepEqual(installs, ['workbuddy', 'opencode']);
  assert.equal((await run(['runtime', 'connect', 'opencode'])).profileId, 'owner-default-opencode');
  assert.equal(
    (await member(['runtime', 'connect', 'openclaw'])).profileId,
    'member-default-openclaw',
  );
  assert.deepEqual((await run(['status'])).main, main);
  await assert.rejects(run(['setup']), /requires a terminal/);
});

test('hh distinguishes external endpoints and pinned commands from missing host installations', async (t) => {
  const { root, localRuntimes, member } = await fixture(t);
  const scope = { tenantId: 'test', accountId: 'member', agentId: 'default' };
  const plugin = join(root, 'harness-plugins', 'openclaw');
  await mkdir(plugin, { recursive: true });
  await writeFile(
    join(plugin, 'openclaw.plugin.json'),
    JSON.stringify({ contracts: { tools: [] } }),
  );
  await writeFile(
    join(root, 'desktop-harnesses.json'),
    JSON.stringify([
      { kind: 'opencode', scope, port: 9801 },
      { kind: 'openclaw', scope, port: 9802 },
    ]),
  );
  const managed = createManagedHarnesses(root, root, piInstallations);
  t.after(() => managed.close());
  await managed.restore(localRuntimes);
  const { items, installations, canManage } = await member(['runtime', 'list']);
  assert.equal(canManage, false);
  for (const kind of ['opencode', 'openclaw']) {
    const restored = items.find(
      (item) => item.kind === kind && item.profileId !== 'remote-opencode',
    );
    assert.equal(restored.installed, false);
    assert.equal(restored.availability, 'not_installed');
  }
  for (const id of ['remote-opencode', 'pinned-agy']) {
    const profile = items.find((item) => item.profileId === id);
    assert.equal(installations.find((item) => item.kind === profile.kind).installed, false);
    assert.equal(profile.installed, null);
    assert.equal(profile.availability, 'unchecked');
    assert.equal(profile.check, 'hh runtime models ' + id);
    assert.equal(profile.hint, undefined);
  }
});

test('hh selects an unambiguous Pi model and re-reads its provider after revision-safe edits', async (t) => {
  const { run } = await fixture(t);
  const configurations = await run(['model', 'list']);
  assert.deepEqual(configurations.items, []);
  assert.equal(configurations.scope, 'custom');
  assert.match(configurations.hint, /hh runtime models PROFILE_ID/);
  const key = randomUUID();
  const add = (name) =>
    run(
      [
        'model',
        'add',
        '--name',
        name,
        '--model',
        'my-model',
        '--protocol',
        'responses',
        '--base-url',
        'https://model.example.test/v1',
        '--api-key-stdin',
      ],
      { input: key + '\n' },
    );
  const first = await add('First');
  const second = await add('Second');
  assert.ok(first.id && first.id !== second.id);
  assert.equal(first.hasApiKey, true);
  assert.equal(first.editable, true);
  const { items } = await run(['model', 'list']);
  assert.deepEqual(
    items.find((item) => item.id === first.id),
    first,
  );
  assert.ok(!JSON.stringify(items).includes(key));

  const models = () => run(['runtime', 'models', 'test-pi']);
  const provider = (await models()).items.find((m) => m.configurationId === first.id).provider;
  const use = ['runtime', 'use', 'test-pi'];
  const select = [...use, '--configuration', first.id];
  await assert.rejects(
    run([...use, '--model', 'my-model']),
    (error) =>
      error.code === 1 &&
      !error.stdout &&
      error.stderr.includes(first.id) &&
      error.stderr.includes(second.id),
  );
  await assert.rejects(run([...select, '--permission', 'full']), /--yes/);
  await assert.rejects(run([...select, '--permission', 'auto']), /Unsupported permission/);
  await assert.rejects(run([...select, '--model', 'my-model']), /Choose --configuration/);
  await assert.rejects(run([...select, '--effort', 'unsupported']), /Unsupported --effort/);
  const saved = await run([
    ...use,
    '--model',
    'my-model',
    '--provider',
    provider,
    '--permission',
    'ask',
  ]);
  assert.equal(saved.model.provider, provider);
  assert.equal(saved.model.configurationId, first.id);
  assert.equal(saved.permission, 'ask');
  assert.equal((await run(select)).status, 'unchanged');
  assert.equal(
    (await run(['runtime', 'list'])).items.find((item) => item.current).profileId,
    'test-pi',
  );

  const edit = ['model', 'edit', first.id];
  const revision = ['--revision', String(first.revision)];
  const renamed = await run([...edit, '--name', 'Renamed', ...revision]);
  assert.equal(renamed.hasApiKey, true);
  await assert.rejects(
    run([...edit, '--model', 'new-model', ...revision]),
    (error) => error.code === 1 && error.stderr.includes('Current revision ' + renamed.revision),
  );
  await assert.rejects(run([...edit, '--api-key-stdin']), /non-empty line/);
  const updated = await run([...edit, '--api-key-stdin'], { input: randomUUID() });
  assert.ok(updated.revision > renamed.revision);
  const next = await run(select);
  assert.notEqual(next.model.provider, provider);
  assert.equal(next.permission, 'ask');
  assert.deepEqual((await run(['status'])).main.model, next.model);
});
