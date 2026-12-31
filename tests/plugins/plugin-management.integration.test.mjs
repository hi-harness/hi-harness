import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pluginPackageSpec } from '@hi-harness/contracts';
import { runtime, token, other } from '../support/npm-runtime.mjs';

const id = 'example-permissions';
const name = '@fixture/permissions';
const view = async (chat) => (await chat.plugins()).items.find((item) => item.manifest.id === id);
const basic = ['http:register', 'storage:read'];
function plugin(version = '1.0.0', fail = false) {
  const permissions =
    version === '1.0.0' ? ['secrets:manage'] : ['hooks:listen', 'storage:intercept:demo'];
  const manifest = {
    id,
    kind: 'extension',
    version,
    contractVersion: 1,
    implementation: 'implemented',
    capabilities: [
      ...basic,
      ...permissions.map((p) => (p.startsWith('storage:intercept:') ? 'storage:intercept' : p)),
    ],
  };
  return {
    'package.json': JSON.stringify({
      name,
      version,
      author: 'Fixture Author <fixture@example.org>',
      files: ['index.mjs'],
      hhPlugin: {
        entry: 'index.mjs',
        kind: 'extension',
        runtimeApi: '^1.0.0',
        permissions,
        schemaVersion: version === '3.0.0' ? 2 : 1,
      },
    }),
    'index.mjs':
      'export default {manifest:' +
      JSON.stringify(manifest) +
      ',migrate(value){return value;},async create(api){' +
      (fail ? 'throw Error("do not expose private output");' : '') +
      "api.http.register({method:'GET',path:'/failure',async handle(){throw Error('fixture private data')}});" +
      "api.http.register({method:'GET',path:'/state',async handle(){return {body:{config:api.config}}}})}}",
  };
}
async function fixtures(t) {
  const registry = { latest: '2.0.0', fail: false, calls: [] };
  const service = await runtime(
    t,
    async (spec, target) => {
      registry.calls.push(spec);
      const { version } = pluginPackageSpec(spec);
      const folder = join(target, 'node_modules', name);
      await mkdir(folder, { recursive: true });
      for (const [filename, data] of Object.entries(plugin(version, registry.fail)))
        await writeFile(join(folder, filename), data);
    },
    async () => registry.latest,
  );
  return { service, registry, chat: service.chat() };
}

test('preview statically checks an exact release and removes staging without loading the entry or installing', async (t) => {
  const targets = [];
  const service = await runtime(t, async (spec, target) => {
    targets.push(target);
    const version = pluginPackageSpec(spec).version;
    const folder = join(target, 'node_modules', name);
    await mkdir(folder, { recursive: true });
    if (version === '4.0.0') throw new Error('private registry diagnostic');
    const files = plugin(version === '3.0.0' ? '1.0.0' : version);
    if (version === '5.0.0') files['index.mjs'] = 'export default createPlugin();';
    if (version === '6.0.0')
      files['package.json'] = files['package.json'].replace('^1.0.0', '^99.0.0');
    files['index.mjs'] = 'throw Error("preview must not execute code");\n' + files['index.mjs'];
    for (const [filename, data] of Object.entries(files))
      await writeFile(join(folder, filename), data);
  });
  const chat = service.chat();
  await assert.rejects(service.chat(other).previewPluginPackage(name, null), { status: 403 });
  await assert.rejects(
    service.gateway().request('POST', '/v1/plugins/install', {
      preview: name,
      installationId: null,
      allow: ['secrets:manage'],
    }),
    { status: 400 },
  );
  assert.equal(targets.length, 0);
  await assert.rejects(chat.previewPluginPackage(name + '@latest', null), { status: 400 });
  const preview = await chat.previewPluginPackage(name + '@1.0.0', null);
  assert.deepEqual(preview, {
    state: 'preview',
    name,
    version: '1.0.0',
    kind: 'extension',
    author: 'Fixture Author',
    runtimeApi: '^1.0.0',
    pluginId: id,
    checkedFiles: 2,
    runtimeChecks: false,
    permissions: ['secrets:manage', ...basic],
  });
  assert.deepEqual(await chat.previewPluginPackage(name + '@3.0.0', null), {
    state: 'failed',
    error: 'invalid_package',
  });
  assert.deepEqual(await chat.previewPluginPackage(name + '@4.0.0', null), {
    state: 'failed',
    error: 'download_failed',
  });
  assert.equal(await view(chat), undefined);
  const dynamic = await chat.previewPluginPackage(name + '@5.0.0', null);
  assert.equal(dynamic.state, 'preview');
  assert.equal(dynamic.runtimeChecks, true);
  assert.equal(dynamic.pluginId, undefined);
  assert.deepEqual(dynamic.permissions, ['hooks:listen', 'storage:intercept:demo']);
  const incompatible = await chat.previewPluginPackage(name + '@6.0.0', null);
  assert.equal(incompatible.error, 'incompatible_runtime');
  assert.equal(incompatible.requiredRuntimeApi, '^99.0.0');
  assert.equal(targets.length, 5);
  for (const dir of targets) await assert.rejects(stat(dir), { code: 'ENOENT' });
});

test('preview compares a selected installation and a pinned update still requests newly required permissions', async (t) => {
  const { chat, registry } = await fixtures(t);
  await chat.installPlugin(name, ['secrets:manage']);
  const before = await view(chat);
  const { installationId } = before;
  await assert.rejects(chat.previewPluginPackage(name + '@2.0.0', null), { status: 409 });
  const same = await chat.previewPluginPackage(name, installationId);
  assert.equal(same.version, '1.0.0');
  const next = await chat.previewPluginPackage(name + '@2.0.0', installationId);
  assert.deepEqual(next.installed, {
    version: '1.0.0',
    permissions: ['secrets:manage', ...basic],
    revoked: [],
  });
  assert.deepEqual(next.permissions, ['hooks:listen', 'storage:intercept:demo', ...basic]);
  assert.deepEqual(await view(chat), before);
  registry.latest = '3.0.0';
  const [review] = await chat.updatePlugins({ name, installationId, version: next.version });
  assert.equal(review.error, 'approval_required');
  assert.deepEqual(review.requiredPermissions, ['hooks:listen', 'storage:intercept:demo']);
  assert.deepEqual(registry.calls, [name, name + '@1.0.0', name + '@2.0.0', name + '@2.0.0']);
  assert.equal((await view(chat)).manifest.version, '1.0.0');
  const revoked = await chat.revokePluginPermissions(id, ['secrets:manage'], installationId);
  assert.deepEqual(
    (await chat.previewPluginPackage(name + '@1.0.0', revoked.installationId)).installed.revoked,
    ['secrets:manage'],
  );
  await assert.rejects(chat.previewPluginPackage(name + '@2.0.0', installationId), { status: 409 });
});

test('details and rollback use only successful assistant-local releases, require lost grants and preserve disabled state', async (t) => {
  const { service, registry, chat } = await fixtures(t);
  const original = ['secrets:manage'];
  await chat.installPlugin(name, original);
  let details = (await view(chat)).details;
  assert.equal(details.author, 'Fixture Author');
  assert.equal(details.runtimeApi, '^1.0.0');
  assert.deepEqual(details.history, []);
  assert.ok(details.activationMs >= 0);
  assert.equal(details.diagnostics[0].event, 'activate');
  for (let i = 0; i < 21; i++) await assert.rejects(chat.pluginRequest(id, 'GET', '/failure'));
  const events = (await view(chat)).details.diagnostics;
  assert.equal(events.length, 20);
  assert.ok(events.every((event) => event.code === 'http_failed'));
  assert.doesNotMatch(JSON.stringify(events), /fixture private data/);
  assert.deepEqual(await chat.rollbackPlugin(name, '5.5.5'), {
    state: 'failed',
    error: 'conflict',
  });
  assert.equal(registry.calls.length, 1);
  await chat.setPluginEnabled(id, false);
  await chat.configurePlugin(id, { example: 'saved' });
  const allow = ['hooks:listen', 'storage:intercept:demo'];
  assert.equal((await chat.updatePlugins({ name, allow }))[0].status, 'updated');
  await service.restart();
  details = (await view(chat)).details;
  assert.deepEqual(details.history, ['1.0.0']);
  assert.deepEqual(details.removedPermissions, original);
  assert.deepEqual(details.addedPermissions, allow);
  const second = service.chat(token, (await service.gateway().createAgent('Second')).agentId);
  assert.equal((await second.rollbackPlugin(name, '1.0.0', original)).error, 'conflict');
  await assert.rejects(service.chat(other).rollbackPlugin(name, '1.0.0', original), {
    status: 403,
  });
  assert.deepEqual(await chat.rollbackPlugin(name, '1.0.0'), {
    state: 'approval_required',
    version: '1.0.0',
    requiredPermissions: original,
  });
  assert.equal((await view(chat)).manifest.version, '2.0.0');
  assert.equal((await chat.rollbackPlugin(name, '1.0.0', original)).state, 'disabled');
  const restored = await view(chat);
  assert.equal(restored.desiredEnabled, false);
  assert.deepEqual(restored.config, { example: 'saved' });
  assert.deepEqual(restored.details.history, ['2.0.0']);
  assert.equal(restored.details.diagnostics[0].event, 'rollback');
  await chat.setPluginEnabled(id, true);
  registry.fail = true;
  assert.deepEqual(await chat.rollbackPlugin(name, '2.0.0', allow), {
    state: 'failed',
    error: 'activation_failed',
  });
  assert.deepEqual((await chat.pluginRequest(id, 'GET', '/state')).config, { example: 'saved' });
  assert.deepEqual((await view(chat)).details.history, ['2.0.0']);
  registry.fail = false;
  registry.latest = '3.0.0';
  assert.equal((await chat.updatePlugins({ name, allow }))[0].status, 'updated');
  assert.equal((await chat.rollbackPlugin(name, '1.0.0', original)).error, 'conflict');
  assert.equal((await view(chat)).manifest.version, '3.0.0');
});

test('revocation drains the plugin, survives restart and cannot be bypassed by enabling or replacing versions', async (t) => {
  const { service, chat } = await fixtures(t);
  const allow = ['secrets:manage'];
  await chat.installPlugin(name, allow);
  await assert.rejects(service.chat(other).revokePluginPermissions(id, allow), { status: 403 });
  for (const permissions of [[], ['channel:register'], ['*'], ['secrets:manage', 'secrets:manage']])
    await assert.rejects(chat.revokePluginPermissions(id, permissions), { status: 400 });
  assert.equal((await view(chat)).state, 'enabled');
  const revoked = await chat.revokePluginPermissions(id, ['storage:read', 'secrets:manage']);
  assert.equal(revoked.desiredEnabled, false);
  assert.deepEqual(revoked.grants, ['http:register']);
  assert.deepEqual(revoked.details.revoked, ['storage:read', 'secrets:manage']);
  assert.equal(revoked.details.diagnostics[0].event, 'revoke');
  await assert.rejects(chat.pluginRequest(id, 'GET', '/state'), { status: 404 });
  await service.restart();
  await assert.rejects(chat.setPluginEnabled(id, true), { status: 403 });
  assert.equal((await chat.installPluginWithReview(name)).state, 'approval_required');
  const partial = await chat.installPluginWithReview(name, allow);
  assert.equal(partial.state, 'approval_required');
  assert.deepEqual(partial.requiredPermissions, ['storage:read', 'secrets:manage']);
  const grants = ['hooks:listen', 'storage:intercept:demo'];
  const [denied] = await chat.updatePlugins({ name, allow: grants });
  assert.equal(denied.error, 'approval_required');
  assert.ok(denied.requiredPermissions.includes('storage:read'));
  assert.equal((await view(chat)).manifest.version, '1.0.0');
  assert.equal(
    (await chat.installPluginWithReview(name + '@1.0.0', partial.requiredPermissions)).state,
    'enabled',
  );
  assert.deepEqual((await view(chat)).details.revoked, []);
  await chat.updatePlugins({ name, allow: grants });
  const reduced = await chat.revokePluginPermissions(id, ['storage:intercept:demo']);
  assert.deepEqual(reduced.storageCollections, []);
  assert.ok(!reduced.grants.includes('storage:intercept'));
  await service.restart();
  assert.deepEqual((await view(chat)).details.revoked, ['storage:intercept:demo']);
});

function trialInput() {
  const files = Object.entries(plugin()).map(([path, contents]) => ({
    path,
    data: Buffer.from(contents).toString('base64'),
  }));
  return { files };
}

test('a desktop trial cannot replace or remove an installed package with the same ID', async (t) => {
  const { chat, registry } = await fixtures(t);
  const input = trialInput();
  await chat.installPlugin(name, ['secrets:manage']);
  const original = await view(chat);
  assert.equal((await chat.inspectPluginTrial(input)).pluginId, id);
  await assert.rejects(chat.startPluginTrial(input), { status: 409 });
  await assert.rejects(chat.stopPluginTrial(id), { status: 403 });
  assert.deepEqual(await view(chat), original);
  assert.deepEqual(registry.calls, [name]);
});

test('an old editor or toggle cannot target a replacement with the same plugin ID', async (t) => {
  const { chat, service } = await fixtures(t);
  const cli = service.chat();
  await chat.startPluginTrial(trialInput());
  const trial = (await view(chat)).installationId;
  assert.ok(trial);
  await chat.setPluginEnabled(id, false, trial);
  await chat.configurePlugin(id, { marker: 'trial' }, trial);
  await cli.stopPluginTrial(id, trial);
  await cli.installPlugin(name, ['secrets:manage']);
  const installed = (await view(chat)).installationId;
  assert.ok(installed && trial !== installed);
  await assert.rejects(chat.setPluginEnabled(id, false, trial), { status: 409 });
  assert.equal((await view(cli)).state, 'enabled');
  await cli.setPluginEnabled(id, false);
  await cli.configurePlugin(id, { marker: 'installed' }, installed);
  await assert.rejects(chat.configurePlugin(id, { marker: 'old draft' }, trial), { status: 409 });
  await assert.rejects(chat.setPluginEnabled(id, true, trial), { status: 409 });
  await assert.rejects(chat.setPluginEnabled(id, true, 'invalid'), { status: 400 });
  await assert.rejects(chat.configurePlugin(id, {}, null), { status: 400 });
  await service.restart();
  await assert.rejects(chat.setPluginEnabled(id, true, installed), { status: 409 });
  const restored = await view(chat);
  assert.equal(restored.desiredEnabled, false);
  assert.deepEqual(restored.config, { marker: 'installed' });
  assert.equal((await chat.setPluginEnabled(id, true, restored.installationId)).state, 'enabled');
  // Older debug clients send no JSON body on a toggle.
  const legacy = await service.gateway().request('POST', '/v1/plugins/' + id + '/disable');
  assert.equal(legacy.desiredEnabled, false);
});

test('stale desktop confirmations never change a replacement or replay old grants', async (t) => {
  const { chat, service, registry } = await fixtures(t);
  const cli = service.chat();
  const allow = ['secrets:manage'];
  const next = ['hooks:listen', 'storage:intercept:demo'];
  await chat.installPlugin(name, allow);
  const { installationId } = await chat.revokePluginPermissions(id, allow);
  assert.ok(installationId);
  const approve = () => chat.reapprovePlugin(id, installationId, allow);
  await assert.rejects(service.chat(other).reapprovePlugin(id, installationId, allow), {
    status: 403,
  });
  await assert.rejects(chat.reapprovePlugin(id, installationId, [...allow, 'http:register']), {
    status: 409,
  });
  assert.equal((await approve()).state, 'enabled');
  await assert.rejects(approve(), { status: 409 });
  assert.equal(registry.calls.length, 1);
  const pending = await cli.revokePluginPermissions(id, allow);
  await assert.rejects(approve(), { status: 409 });
  assert.equal((await cli.updatePlugins({ name, allow: next }))[0].status, 'updated');
  const replacement = await view(chat);
  assert.notEqual(replacement.installationId, pending.installationId);
  assert.equal(replacement.state, 'registered');
  await assert.rejects(chat.reapprovePlugin(id, pending.installationId, allow), { status: 409 });
  await assert.rejects(
    chat.uninstallPlugin(id, { by: 'id', purge: true, installationId: pending.installationId }),
    { status: 409 },
  );
  await assert.rejects(chat.revokePluginPermissions(id, next, pending.installationId), {
    status: 409,
  });
  await assert.rejects(chat.rollbackPlugin(name, '1.0.0', allow, pending.installationId), {
    status: 409,
  });
  await assert.rejects(chat.installPluginWithReview(name + '@1.0.0', allow, null), { status: 409 });
  assert.equal(registry.calls.length, 2);
  assert.deepEqual(await view(chat), replacement);
  await cli.uninstallPlugin(id, { by: 'id' });
  await cli.installPlugin(name + '@2.0.0', next);
  assert.notEqual((await view(chat)).installationId, replacement.installationId);
  await assert.rejects(
    chat.uninstallPlugin(id, { by: 'id', purge: true, installationId: replacement.installationId }),
    { status: 409 },
  );
  assert.equal((await view(chat)).state, 'enabled');
});
