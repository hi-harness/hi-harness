import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runtime, token } from '../support/npm-runtime.mjs';
import { createDevPluginCatalog } from '../../scripts/dev/local-plugins.mjs';
import { pnpmCommand } from '../../scripts/dev/workspaces.mjs';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
test('a packed extension exposes its UI and tools without replacing the installed package or its settings', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-packed-trial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'plugin');
  await cp(join(repoRoot, 'tests/fixtures/clock'), fixture, { recursive: true });
  const marker = join(dir, 'imported');
  const entry = join(fixture, 'index.js');
  await writeFile(
    entry,
    `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'yes');\n` +
      (await readFile(entry, 'utf8')),
  );
  const pkg = JSON.parse(await readFile(join(fixture, 'package.json'), 'utf8'));
  const base = join(repoRoot, 'distributions/public/dist/plugin-catalog.json');
  async function pack(version, runtimeApi) {
    pkg.version = version;
    pkg.hhPlugin.runtimeApi = runtimeApi;
    await writeFile(join(fixture, 'package.json'), JSON.stringify(pkg));
    const [command, args] = pnpmCommand(['pack', '--pack-destination', dir]);
    await exec(command, args, { cwd: fixture });
    return join(dir, 'example-clock-' + version + '.tgz');
  }
  let archive = await pack('1.2.3', '^2');
  await assert.rejects(createDevPluginCatalog(base, [archive]), /requires Runtime API/);
  await assert.rejects(createDevPluginCatalog(base, [fixture]), /requires Runtime API/);
  await assert.rejects(access(marker), { code: 'ENOENT' });

  archive = await pack('1.2.3', '^1');
  const trial = await createDevPluginCatalog(base, [archive]);
  t.after(trial.cleanup);
  const dependencies = {};
  const service = await runtime(
    t,
    async (_spec, target) => {
      await cp(join(repoRoot, 'tests/fixtures/clock'), join(target, 'node_modules', pkg.name), {
        recursive: true,
      });
    },
    async () => '1.2.3',
    dependencies,
  );
  const chat = service.chat();
  const id = 'test-clock';
  await chat.installPlugin(pkg.name);
  await chat.setPluginEnabled(id, false);
  await chat.configurePlugin(id, { marker: 'installed' });
  dependencies.plugins = trial.plugins;
  await service.restart();
  const view = () =>
    chat.plugins().then(({ items }) => items.find((entry) => entry.manifest.id === id));
  const devTrial = await view();
  assert.match(devTrial.developmentTrial.sourceFingerprint, /^[a-f0-9]{64}$/);
  assert.ok(devTrial.installationId);
  assert.deepEqual(devTrial.config, {});
  await chat.configurePlugin(id, { marker: 'trial' }, devTrial.installationId);
  await chat.setPluginEnabled(id, true, devTrial.installationId);
  assert.equal((await chat.pluginRequest(id, 'GET', '/status')).accountId, 'owner');
  assert.ok((await chat.pluginUi('desktop')).items.some((item) => item.pluginId === id));
  assert.deepEqual(await chat.updatePlugins(), []);
  const discovered = await service.invoke('plugins_discover', { pluginId: id });
  assert.ok(discovered.output.some((tool) => tool.name === 'the_time'));
  assert.equal(
    (
      await service.invoke('plugins_execute', {
        pluginId: id,
        name: 'the_time',
        arguments: { value: 7 },
      })
    ).output.value,
    7,
  );
  delete dependencies.plugins;
  await service.restart();
  await assert.rejects(chat.configurePlugin(id, {}, devTrial.installationId), { status: 409 });
  const restored = await view();
  assert.equal(restored.developmentTrial, undefined);
  assert.equal(restored.desiredEnabled, false);
  assert.equal(restored.packageName, pkg.name);
  assert.deepEqual(restored.config, { marker: 'installed' });
  assert.equal((await chat.updatePlugins({ checkOnly: true }))[0].currentVersion, '1.2.3');
  assert.deepEqual(
    Buffer.from((await trial.plugins[0].readAsset('index.js')).bytes),
    await readFile(join(fixture, 'ui/index.js')),
  );
  await rm(marker);
  await writeFile(join(fixture, 'ui/index.js'), 'changed after the digest was recorded');
  archive = await pack('1.2.4', '^1');
  await assert.rejects(createDevPluginCatalog(base, [archive]), /digest|integrity|asset/i);
  await assert.rejects(access(marker), { code: 'ENOENT' });
  trial.cleanup();
  await assert.rejects(access(trial.catalogPath), { code: 'ENOENT' });
});

test('a local channel can be mounted from a directory or its archive', async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), 'hh-channel-trial-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const id = 'trial-news';
  const manifest = {
    id,
    version: '1.0.0',
    kind: 'channel',
    implementation: 'implemented',
    contractVersion: 1,
  };
  const pkg = {
    name: '@example/trial-news',
    version: manifest.version,
    type: 'module',
    files: ['index.js'],
    hhPlugin: { kind: 'channel', entry: 'index.js', runtimeApi: '^1' },
  };
  await writeFile(join(fixture, 'package.json'), JSON.stringify(pkg));
  await writeFile(
    join(fixture, 'index.js'),
    `export default { manifest: ${JSON.stringify(manifest)},
    presentation: {name:'Trial news',description:'Test news',logo:'',sources:[],summary:'',abilities:[],permissions:[]},
    async create(ctx) { return {
      capabilities: () => ({ingress:[],outbound:false,resumable:false}),
      async start({connectionId}) {
        const last = await ctx.loadCheckpoint(connectionId, 'news');
        if (last !== null && last !== connectionId) throw new Error('Foreign checkpoint');
        await ctx.saveCheckpoint(connectionId, connectionId, 'news');
        if ((await ctx.loadCheckpoint(connectionId, 'news')) !== connectionId) throw new Error('Missing checkpoint');
      }, async stop() {}
    }; }
  };`,
  );
  const [command, args] = pnpmCommand(['pack', '--pack-destination', fixture]);
  await exec(command, args, { cwd: fixture });
  const base = join(repoRoot, 'distributions/public/dist/plugin-catalog.json');
  for (const source of [fixture, join(fixture, 'example-trial-news-1.0.0.tgz')]) {
    const trial = await createDevPluginCatalog(base, [source]);
    t.after(trial.cleanup);
    const dependencies = {};
    const f = await runtime(
      t,
      async (_spec, target) => {
        await cp(fixture, join(target, 'node_modules', pkg.name), { recursive: true });
      },
      async () => pkg.version,
      dependencies,
    );
    const applications = () =>
      f
        .chat()
        .channelApplications({ search: 'Trial news' })
        .then((page) => page.applications);
    await f.chat().installPlugin(pkg.name, ['channel:register']);
    const original = await f
      .chat()
      .addChannel((await applications()).find((app) => app.pluginId === id));
    await f.chat().connectChannel(original.connectionId);
    dependencies.plugins = trial.plugins;
    await f.restart();
    const view = (await f.chat().plugins()).items.find((item) => item.manifest.id === id);
    assert.deepEqual(view.developmentTrial, trial.plugins[0].developmentTrial);
    assert.match(view.developmentTrial.sourceFingerprint, /^[a-f0-9]{64}$/);
    await f.chat().setPluginEnabled(id, true);
    assert.ok(!(await f.chat().connections()).some((c) => c.pluginId === id));
    const app = (await applications()).find((app) => app.pluginId === id);
    assert.ok(app);
    const { connectionId } = await f.chat().addChannel(app);
    assert.notEqual(connectionId, original.connectionId);
    await f.chat().connectChannel(connectionId);
    assert.equal(
      (await f.chat().connections()).find((c) => c.connectionId === connectionId).state,
      'connected',
    );
    await f.chat().setPluginEnabled(id, false);
    assert.ok(!(await applications()).some((app) => app.pluginId === id));
    await f.chat().setPluginEnabled(id, true);
    assert.ok((await f.chat().connections()).some((c) => c.connectionId === connectionId));
    await f.restart();
    await f.chat().setPluginEnabled(id, true);
    assert.ok(!(await f.chat().connections()).some((c) => c.pluginId === id));
    delete dependencies.plugins;
    await f.restart();
    const restored = (await f.chat().connections()).filter((c) => c.pluginId === id);
    assert.deepEqual(
      restored.map((c) => c.connectionId),
      [original.connectionId],
    );
    assert.equal(restored[0].state, 'connected');
  }
});

test('a same-ID trial isolates records, revisions, credentials and scope through restart', async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), 'hh-trial-data-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const id = 'trial-data';
  const permissions = ['secrets:manage'];
  const metadata = {
    name: 'trial-data',
    version: '1.0.0',
    type: 'module',
    files: ['index.js'],
    hhPlugin: { kind: 'extension', entry: 'index.js', permissions },
  };
  await writeFile(join(fixture, 'package.json'), JSON.stringify(metadata));
  const manifest = {
    id,
    version: metadata.version,
    kind: 'extension',
    implementation: 'implemented',
    contractVersion: 1,
    capabilities: ['http:register', 'storage:read', 'storage:write', ...permissions],
  };
  await writeFile(
    join(fixture, 'index.js'),
    `export default {manifest:${JSON.stringify(manifest)},
    async create(ctx) {
      ctx.http.register({method:'GET',path:'/state',async handle() {
        const first = await ctx.storage.list({limit:1});
        const next = first.nextCursor ? await ctx.storage.list({limit:1,cursor:first.nextCursor}) : {items:[]};
        return {body: {secret:await ctx.secrets.read('key'),row:await ctx.storage.get('one'),count:first.items.length+next.items.length}};
      }});
      ctx.http.register({method:'POST',path:'/write',async handle({body}) {
        await ctx.secrets.write('key',body.value);
        for(const id of ['one','two']) await ctx.storage.put({id,expectedRevision:body.revision,value:body.value});
        return {body:true};
      }});
      ctx.http.register({method:'POST',path:'/clear',async handle() {
        await ctx.secrets.delete('key');
        return {body:true};
      }});
    }};`,
  );
  const [command, args] = pnpmCommand(['pack', '--pack-destination', fixture]);
  await exec(command, args, { cwd: fixture });
  const trial = await createDevPluginCatalog(
    join(repoRoot, 'distributions/public/dist/plugin-catalog.json'),
    [join(fixture, 'trial-data-1.0.0.tgz')],
  );
  t.after(trial.cleanup);
  const dependencies = {};
  const service = await runtime(
    t,
    async (_spec, target) => {
      await cp(fixture, join(target, 'node_modules', id), { recursive: true });
    },
    async () => '1.0.0',
    dependencies,
  );
  const chat = service.chat();
  const state = (client = chat) => client.pluginRequest(id, 'GET', '/state');
  const write = (value, revision = null) =>
    chat.pluginRequest(id, 'POST', '/write', { value, revision });
  const empty = { row: null, secret: null, count: 0 };
  await chat.installPlugin(id, permissions);
  await write('installed');
  const installed = await state();
  assert.equal(installed.secret, 'installed');
  assert.equal(installed.row.value, 'installed');
  dependencies.plugins = trial.plugins;
  await service.restart();
  await chat.setPluginEnabled(id, true);
  assert.deepEqual(await state(), empty);
  await write('test');
  await assert.rejects(write('test'));
  await write('trial', 1);
  assert.deepEqual(await state(), {
    row: { id: 'one', value: 'trial', revision: 2 },
    secret: 'trial',
    count: 2,
  });
  const agent = await service.gateway().createAgent('Other');
  const other = service.chat(token, agent.agentId);
  await other.setPluginEnabled(id, true);
  assert.deepEqual(await state(other), empty);
  await chat.setPluginEnabled(id, false);
  await chat.setPluginEnabled(id, true);
  assert.equal((await state()).secret, 'trial');
  await chat.pluginRequest(id, 'POST', '/clear', {});
  assert.equal((await state()).secret, null);
  await service.restart();
  await chat.setPluginEnabled(id, true);
  assert.deepEqual(await state(), empty);
  delete dependencies.plugins;
  await service.restart();
  assert.deepEqual(await state(), installed);
});
