import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  assertReusedRuntimeLocalPlugins,
  createDevStack,
  runtimeReady,
} from '../../scripts/dev/dev-stack.mjs';
import {
  createDevPluginCatalog,
  localPluginChildEnv,
  parseLocalPluginArgs,
  resolveLocalPluginTrials,
} from '../../scripts/dev/local-plugins.mjs';
import { launchWithLocalPlugins } from '../../scripts/dev/runtime-local-plugins.mjs';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

test('parseLocalPluginArgs separates --local-plugin flags and env entries from desktop args', () => {
  const parsed = parseLocalPluginArgs(
    ['--chat-only', '--local-plugin', '/tmp/plugin-a', '--local-plugin=/tmp/plugin-b'],
    { HH_DEV_LOCAL_PLUGINS: '/tmp/plugin-a' },
  );
  assert.deepEqual(parsed.remainingArgs, ['--chat-only']);
  assert.equal(parsed.directories.length, 2);
});

test('local plugin paths survive both dev process boundaries without splitting quoted flags', () => {
  const env = { HH_DEV_LOCAL_PLUGINS: 'one,two' };
  const paths = ['my plugin, v1', 'archive,copy.tgz', process.platform === 'win32' ? 'a;b' : 'a:b'];
  const { directories } = parseLocalPluginArgs(
    paths.flatMap((p) => ['--local-plugin', p]),
    env,
  );
  assert.deepEqual(
    directories,
    ['one', 'two', ...paths].map((p) => join(process.cwd(), p)),
  );
  const child = { ...env, ...localPluginChildEnv(directories) };
  assert.equal(child.HH_DEV_LOCAL_PLUGINS, undefined);
  const watcher = parseLocalPluginArgs([], child);
  const runtime = parseLocalPluginArgs([], localPluginChildEnv(watcher.directories));
  assert.deepEqual(runtime.directories, directories);
  assert.equal(env.HH_DEV_LOCAL_PLUGINS, 'one,two');
});

test('dev fingerprints follow CommonJS extensionless imports without executing them', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-dev-local-cjs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'example-cjs',
      type: 'commonjs',
      hhPlugin: { kind: 'extension', entry: 'plugin.cjs' },
    }),
  );
  await writeFile(
    join(dir, 'plugin.cjs'),
    "require('./helper'); module.exports = {manifest:{id:'example-cjs'}, create(){}};",
  );
  await writeFile(join(dir, 'helper.js'), "require('./data'); throw Error('must not execute')");
  await writeFile(join(dir, 'data.json'), '[1]');
  const [first] = await resolveLocalPluginTrials([dir]);
  await writeFile(join(dir, 'data.json'), '[2]');
  const [second] = await resolveLocalPluginTrials([dir]);
  assert.equal(first.id, 'example-cjs');
  assert.notEqual(first.sourceFingerprint, second.sourceFingerprint);
});

test('createDevPluginCatalog computes UI asset SHA-256 and production entrypoints reject local dev plugins', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-dev-local-plugin-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Create a temp local plugin with UI assets to verify dev catalog generation.
  const fixtureDir = join(dir, 'fixture-plugin');
  await mkdir(join(fixtureDir, 'ui'), { recursive: true });
  await writeFile(join(fixtureDir, 'ui', 'index.js'), 'export function mount() {}\n');
  await writeFile(join(fixtureDir, 'ui', 'style.css'), ':host { display: block; }\n');
  await writeFile(
    join(fixtureDir, 'extension.mjs'),
    `export const fixture = {
      manifest: {
        id: 'fixture-dev-local',
        kind: 'extension',
        version: '0.1.0',
        contractVersion: 1,
        implementation: 'experimental',
        capabilities: ['http:register'],
      },
      async create() {},
    };\n`,
  );
  await writeFile(
    join(fixtureDir, 'package.json'),
    JSON.stringify({
      name: 'fixture-dev-local',
      type: 'module',
      hhPlugin: {
        kind: 'extension',
        entry: 'extension.mjs',
        export: 'fixture',
        ui: {
          contractVersion: 1,
          defaultLocale: 'en',
          entries: { desktop: 'index.js' },
          files: [
            { path: 'index.js', sha256: '0'.repeat(64) },
            { path: 'style.css', sha256: '0'.repeat(64) },
          ],
          contributions: [
            {
              id: 'fixture',
              label: 'Fixture',
              kind: 'page',
              target: 'app.navigation',
              mode: 'append',
              icon: 'link',
            },
          ],
        },
      },
    }),
  );

  const baseCatalog = join(repoRoot, 'distributions/public/dist/plugin-catalog.json');
  const { catalogPath, catalogTrials, cleanup } = await createDevPluginCatalog(baseCatalog, [
    fixtureDir,
  ]);
  t.after(cleanup);

  const merged = JSON.parse(await readFile(catalogPath, 'utf8'));
  const entry = merged.plugins.find((item) => item.manifest.id === 'fixture-dev-local');
  assert.ok(entry);
  assert.deepEqual(
    entry.manifest.ui.files.map((f) => f.path),
    ['index.js', 'style.css'],
  );
  assert.ok(
    entry.manifest.ui.files.every(
      (f) => /^[a-f0-9]{64}$/.test(f.sha256) && f.sha256 !== '0'.repeat(64),
    ),
  );
  const source = catalogTrials.get(entry.manifest.id);
  assert.match(source.sourceFingerprint, /^[a-f0-9]{64}$/);
  await appendFile(join(fixtureDir, 'ui/style.css'), '\n.fixture { color: blue; }');
  const [changed] = await resolveLocalPluginTrials([fixtureDir]);
  assert.notEqual(changed.sourceFingerprint, source.sourceFingerprint);

  // Sentinel plugin writes a marker file if imported by production entrypoints.
  const sentinelDir = join(dir, 'sentinel-plugin');
  const markerFile = join(dir, 'sentinel-executed.txt');
  await mkdir(sentinelDir);
  await writeFile(
    join(sentinelDir, 'index.mjs'),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'executed'); export const sentinel = { manifest: { id: 'sentinel-dev', kind: 'extension', version: '0.1.0', contractVersion: 1, implementation: 'experimental' }, async create() {} };\n`,
  );
  await writeFile(
    join(sentinelDir, 'package.json'),
    JSON.stringify({
      name: 'sentinel-dev',
      type: 'module',
      hhPlugin: { kind: 'extension', entry: 'index.mjs', export: 'sentinel' },
    }),
  );

  for (const prodEntry of [
    join(repoRoot, 'distributions/public/dist/runtime.js'),
    join(repoRoot, 'distributions/public/dist/desktop.js'),
  ]) {
    await assert.rejects(
      () =>
        exec(process.execPath, [prodEntry], {
          env: { ...process.env, HH_DEV_LOCAL_PLUGINS: sentinelDir },
        }),
      (err) => err.code === 1 && err.stderr.includes('local_dev_plugins_not_allowed'),
    );
    await assert.rejects(
      () =>
        exec(process.execPath, [prodEntry, '--local-plugin', sentinelDir], {
          env: { ...process.env, HH_DEV_LOCAL_PLUGINS: '' },
        }),
      (err) => err.code === 1 && err.stderr.includes('local_dev_plugins_not_allowed'),
    );
  }
  await assert.rejects(() => access(markerFile), { code: 'ENOENT' });
});

test('createDevStack verifies requested local plugins when reusing an already-ready Runtime', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-dev-reuse-local-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fixtureDir = join(dir, 'fixture-plugin');
  const marker = join(dir, 'executed');
  const dependency = join(fixtureDir, 'lib', 'leaf.js');
  await mkdir(join(fixtureDir, 'lib'), { recursive: true });
  await writeFile(dependency, 'export const build = 1;');
  await writeFile(join(fixtureDir, 'helper.js'), "export { build } from './lib/leaf.js';");
  await writeFile(
    join(fixtureDir, 'extension.mjs'),
    `import { writeFileSync } from 'node:fs';
    import { build } from './helper.js';
    writeFileSync(${JSON.stringify(marker)}, String(build));
    export const fixture = {
      manifest: {
        id: 'fixture-reuse-local',
        kind: 'extension',
        version: '0.1.0',
        contractVersion: 1,
        implementation: 'experimental',
      },
      async create() {},
    };\n`,
  );
  await writeFile(
    join(fixtureDir, 'package.json'),
    JSON.stringify({
      name: 'fixture-reuse-local',
      type: 'module',
      hhPlugin: { kind: 'extension', entry: 'extension.mjs', export: 'fixture' },
    }),
  );

  const metadata = join(fixtureDir, 'package.json');
  const pkg = JSON.parse(await readFile(metadata, 'utf8'));
  await writeFile(metadata, JSON.stringify({ ...pkg, version: '0.1.1' }));
  await assert.rejects(resolveLocalPluginTrials([fixtureDir]), /manifest version does not match/);
  await writeFile(metadata, JSON.stringify({ ...pkg, version: '0.1.0' }));
  const requested = await resolveLocalPluginTrials([fixtureDir]);
  const id = 'fixture-reuse-local';
  assert.equal(requested[0].id, id);
  await assert.rejects(access(marker), { code: 'ENOENT' });
  await assert.rejects(
    resolveLocalPluginTrials([join(dir, 'packed.tgz')]),
    /Stop the running Runtime/,
  );

  let items = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer dev-fixture-token') {
      res.writeHead(401).end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/v1/status') {
      res.end(JSON.stringify({ protocolVersion: 1, persistence: 'sqlite' }));
      return;
    }
    if (req.url === '/v1/plugins') {
      res.end(JSON.stringify({ items }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  const connectionFile = join(dir, 'desktop-connection.json');
  await writeFile(
    connectionFile,
    JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'dev-fixture-token' }),
  );
  const settings = { connectionFile, gateway: { host: '127.0.0.1', port } };

  // A same-ID npm installation or a Runtime without source metadata must not satisfy a trial.
  items = [{ manifest: { id }, packageName: 'fixture-reuse-local', removable: true }];
  let runtimeStarts = 0;
  let desktopStarts = 0;
  const rejectedStack = createDevStack({
    ready: () => runtimeReady(settings),
    verifyReused: () => assertReusedRuntimeLocalPlugins(settings, requested, [fixtureDir]),
    startRuntime: () => {
      runtimeStarts++;
      throw new Error('unexpected startRuntime');
    },
    startDesktop: () => {
      desktopStarts++;
      throw new Error('unexpected startDesktop');
    },
    log: () => {},
  });
  await assert.rejects(
    () => rejectedStack.started,
    (error) =>
      error.message.includes('fixture-reuse-local') && error.message.includes('--local-plugin'),
  );
  await rejectedStack.close();
  assert.equal(runtimeStarts, 0);
  assert.equal(desktopStarts, 0);

  items = [];
  await assert.rejects(assertReusedRuntimeLocalPlugins(settings, requested), /--local-plugin/);
  const base = join(repoRoot, 'distributions/public/dist/plugin-catalog.json');
  const other = join(dir, 'another-checkout');
  await cp(fixtureDir, other, { recursive: true });
  const wrong = await createDevPluginCatalog(base, [other]);
  t.after(wrong.cleanup);
  items = [{ manifest: { id }, developmentTrial: wrong.catalogTrials.get(id) }];
  await assert.rejects(assertReusedRuntimeLocalPlugins(settings, requested), /--local-plugin/);

  const trial = await createDevPluginCatalog(base, [fixtureDir]);
  t.after(trial.cleanup);
  assert.equal(await readFile(marker, 'utf8'), '1');
  const matching = { manifest: { id }, developmentTrial: trial.catalogTrials.get(id) };
  items = [matching, { manifest: { id: 'extra' }, developmentTrial: wrong.catalogTrials.get(id) }];
  await assert.rejects(assertReusedRuntimeLocalPlugins(settings, requested), /--local-plugin/);
  items = [matching];
  // Omitting --local-plugin must not silently reuse a Runtime that shadows an installed ID.
  await assert.rejects(assertReusedRuntimeLocalPlugins(settings, []), /--local-plugin/);
  // A trial started interactively in Settings is independent of the launch flags.
  const desktopTrial = {
    manifest: { id: 'desktop-only' },
    developmentTrial: { sourceFingerprint: 'desktop', removable: true },
  };
  items = [desktopTrial];
  await assertReusedRuntimeLocalPlugins(settings, []);
  items = [matching, desktopTrial];
  // The same directory and build may be reused.
  const desktopDeferred = Promise.withResolvers();
  const acceptedStack = createDevStack({
    ready: () => runtimeReady(settings),
    verifyReused: () => assertReusedRuntimeLocalPlugins(settings, requested, [fixtureDir]),
    startRuntime: () => {
      runtimeStarts++;
      throw new Error('unexpected startRuntime');
    },
    startDesktop: () => {
      desktopStarts++;
      return {
        child: { pid: null, exitCode: null, signalCode: null, kill() {} },
        exited: desktopDeferred.promise,
      };
    },
    log: () => {},
  });
  assert.equal(await acceptedStack.started, true);
  assert.equal(runtimeStarts, 0);
  assert.equal(desktopStarts, 1);
  desktopDeferred.resolve({ code: 0, signal: null });
  await acceptedStack.close();
  await writeFile(dependency, 'export const build = 2;');
  const newHelper = await resolveLocalPluginTrials([fixtureDir]);
  await assert.rejects(assertReusedRuntimeLocalPlugins(settings, newHelper), /--local-plugin/);
  await writeFile(dependency, 'export const build = 1;');
  assert.deepEqual(await resolveLocalPluginTrials([fixtureDir]), requested);
  await appendFile(join(fixtureDir, 'extension.mjs'), '\n// new build');
  const rebuilt = await resolveLocalPluginTrials([fixtureDir]);
  await assert.rejects(assertReusedRuntimeLocalPlugins(settings, rebuilt), /--local-plugin/);
  await appendFile(dependency, '\nexport const load = path => import(path);');
  await assert.rejects(resolveLocalPluginTrials([fixtureDir]), /Stop the running Runtime/);
});

test('development trials preserve distribution bindings and use the selected catalog', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-dev-distribution-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pluginCatalog = join(directory, 'custom.json');
  await writeFile(pluginCatalog, JSON.stringify({ version: 1, plugins: [] }));
  const sources = [join(repoRoot, 'tests/fixtures/clock')];
  const embedding = () => {};
  const login = () => {};
  const builtIn = { definition: { manifest: { id: 'distribution-extension' } } };
  let launched;
  const dispose = await launchWithLocalPlugins(
    {
      pluginCatalog,
      launchRuntime(start, catalog) {
        assert.notEqual(catalog, pluginCatalog);
        start(
          {
            plugins: [builtIn],
            authenticate: login,
            configurePlugin(registration, dataRoot) {
              assert.equal(registration, builtIn);
              return { ...registration, dataRoot };
            },
          },
          embedding,
        );
      },
    },
    sources,
    (dependencies, accountEmbedding) => {
      assert.equal(accountEmbedding, embedding);
      launched = dependencies;
    },
  );
  t.after(dispose);
  assert.equal(launched.authenticate, login);
  assert.deepEqual(launched.plugins, [builtIn]);
  assert.equal(launched.configurePlugin(builtIn, directory).dataRoot, directory);
  const extensions = launched.installedPlugins.extensions();
  assert.deepEqual(
    extensions.map(({ definition }) => definition.manifest.id),
    ['test-clock'],
  );
  const trial = launched.configurePlugin(extensions[0], directory);
  const [requested] = await resolveLocalPluginTrials(sources);
  assert.equal(trial.developmentTrial.sourceFingerprint, requested.sourceFingerprint);
  await assert.rejects(
    launchWithLocalPlugins({ pluginCatalog }, sources, () => {}),
    /launchRuntime/,
  );
});
