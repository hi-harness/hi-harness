import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, cp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parsePluginTrialInput } from '@hi-harness/plugin-sdk';
import { pnpmCommand } from '../../scripts/dev/workspaces.mjs';
import { runtime, other, token } from '../support/npm-runtime.mjs';
import { testDirectory } from '../support/test-directory.mjs';

const encoded = (text) => Buffer.from(text).toString('base64');

test('trial uploads reject ambiguous, oversized and invalid input before staging', () => {
  const file = { path: 'index.js', data: encoded('ok') };
  for (const input of [
    { files: [] },
    { files: [file], archive: file.data },
    { files: [file, { ...file, path: 'INDEX.js' }] },
    { files: [{ ...file, data: 'ABCD!!' }] },
    { files: [{ ...file, data: Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64') }] },
    {
      files: [
        { ...file, data: Buffer.alloc(8 * 1024 * 1024).toString('base64') },
        { ...file, path: 'more.js' },
      ],
    },
    ...[
      '/tmp/file',
      'C:/data',
      '../root.js',
      'nested/../file',
      '.env',
      'dir/.git/index',
      'node_modules/pkg/index.js',
      'a\\b',
      'COM1.js',
    ].map((path) => ({ files: [{ ...file, path }] })),
  ])
    assert.throws(() => parsePluginTrialInput(input), { code: 'invalid_request' });
});

test('review never imports code and confirmed trials stop, remove their files and clear data on restart', async (t) => {
  const root = await testDirectory('hh-desktop-trial-');
  const name = '@fixture/desktop-trial',
    id = 'desktop-trial',
    version = '1.0.0';
  const capabilities = ['http:register', 'storage:read', 'storage:write', 'secrets:manage'];
  const manifest = {
    id,
    version,
    kind: 'extension',
    contractVersion: 1,
    implementation: 'implemented',
    capabilities,
  };
  const metadata = {
    name,
    version,
    type: 'module',
    files: ['entry.js'],
    hhPlugin: {
      kind: 'extension',
      entry: 'entry.js',
      permissions: ['secrets:manage'],
      runtimeApi: '^1',
    },
  };
  const marker = join(root, 'loaded');
  function trial(meta = metadata, log = marker, prefix = '', fail = false) {
    const source = `
      import {writeFileSync} from 'node:fs';
      writeFileSync(${JSON.stringify(log)},import.meta.url);
      export default {
        manifest:${JSON.stringify(manifest)},
        async create(api){
          if(${fail}) throw new Error('untrusted failure detail');
          api.http.register({method:'GET',path:'/state',async handle(){
            return {body:{secret:await api.secrets.read('value'),record:(await api.storage.get('one'))?.value??null}};
          }});
          api.http.register({method:'POST',path:'/write',async handle(){
            await api.storage.put({id:'one',expectedRevision:null,value:'private'});
            await api.secrets.write('value','temporary');
            return {body:true};
          }});
        }
      }`;
    return {
      files: [
        { path: 'package.json', data: encoded(JSON.stringify(meta)) },
        { path: 'entry.js', data: encoded(prefix + source) },
      ],
    };
  }
  const f = await runtime(
    t,
    async () => assert.fail('Trial must not install packages'),
    async () => assert.fail('Updates must ignore trials'),
  );
  const chat = f.chat(),
    input = trial();
  const items = async (client = chat) =>
    (await client.plugins()).items.find((v) => v.manifest.id === id);
  await assert.rejects(f.chat(other).inspectPluginTrial(input), { status: 403 });
  await assert.rejects(f.chat(other).startPluginTrial(input), { status: 403 });
  await assert.rejects(chat.inspectPluginTrial(trial({ ...metadata, version: '1.1.0' })), {
    status: 400,
  });
  await assert.rejects(
    chat.startPluginTrial(
      trial({ ...metadata, hhPlugin: { ...metadata.hhPlugin, runtimeApi: '^2' } }),
    ),
    { status: 409 },
  );
  await assert.rejects(
    chat.inspectPluginTrial(
      trial({ ...metadata, dependencies: { unbundled: '1.0.0' } }, marker, "import 'unbundled';"),
    ),
    { status: 400 },
  );
  const review = await chat.inspectPluginTrial(input);
  assert.equal(review.pluginId, id);
  assert.equal(review.runtimeApi, '^1');
  assert.deepEqual([...review.permissions].sort(), [...capabilities].sort());
  await assert.rejects(access(marker), { code: 'ENOENT' });
  assert.equal(await items(), undefined);

  const failed = join(root, 'failed');
  await assert.rejects(chat.startPluginTrial(trial(metadata, failed, '', true)), { status: 503 });
  await assert.rejects(access(fileURLToPath(await readFile(failed, 'utf8'))), { code: 'ENOENT' });
  assert.equal(await items(), undefined);
  const started = await chat.startPluginTrial(input);
  assert.equal(started.state, 'enabled');
  assert.equal((await items()).developmentTrial.removable, true);
  const agent = await f.gateway().createAgent('Separate');
  assert.equal(await items(f.chat(token, agent.agentId)), undefined);
  assert.deepEqual(await chat.updatePlugins({ checkOnly: true }), []);
  const duplicate = join(root, 'duplicate');
  await assert.rejects(chat.startPluginTrial(trial(metadata, duplicate)), { status: 409 });
  await assert.rejects(access(duplicate), { code: 'ENOENT' });
  await assert.rejects(chat.uninstallPlugin(id, { purge: true }), { status: 403 });
  await assert.rejects(f.chat(other).stopPluginTrial(id), { status: 403 });
  await chat.pluginRequest(id, 'POST', '/write', {});
  assert.deepEqual(await chat.pluginRequest(id, 'GET', '/state'), {
    secret: 'temporary',
    record: 'private',
  });
  const filename = async () => fileURLToPath(await readFile(marker, 'utf8'));
  const first = await filename();
  await access(first);
  await chat.stopPluginTrial(id);
  assert.equal(await items(), undefined);
  await assert.rejects(access(first), { code: 'ENOENT' });
  await chat.startPluginTrial(input);
  assert.deepEqual(await chat.pluginRequest(id, 'GET', '/state'), { secret: null, record: null });
  const second = await filename();
  assert.notEqual(first, second);
  await f.restart();
  assert.equal(await items(), undefined);
  await assert.rejects(access(second), { code: 'ENOENT' });
});

test('desktop tarball trials keep UI assets and only stage reviewed files without npm scripts', async (t) => {
  const root = await testDirectory('hh-desktop-archive-');
  const folder = join(root, 'package');
  await cp(new URL('../fixtures/clock/', import.meta.url), folder, { recursive: true });
  const metadata = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'));
  metadata.files.push('sibling.js', 'extra.txt');
  metadata.scripts = { postinstall: 'node -e "process.exit(1)"' };
  await writeFile(join(folder, 'package.json'), JSON.stringify(metadata));
  await writeFile(join(folder, 'extra.txt'), 'excluded');
  await writeFile(join(folder, 'sibling.js'), 'export const answer=42;');
  const entry = join(folder, 'index.js');
  const marker = join(root, 'loaded');
  await writeFile(
    entry,
    `
    import {writeFileSync} from 'node:fs';
    import {answer} from './sibling.js';
    if(answer!==42) throw Error();
    writeFileSync(${JSON.stringify(marker)},import.meta.url);
    ${await readFile(entry, 'utf8')}`,
  );
  const [command, args] = pnpmCommand(['pack', '--pack-destination', root]);
  await promisify(execFile)(command, args, { cwd: folder });
  const archive = (await readFile(join(root, 'example-clock-1.2.3.tgz'))).toString('base64');
  const f = await runtime(t, async () => assert.fail('Must not install packages'));
  const chat = f.chat();
  assert.equal((await chat.inspectPluginTrial({ archive })).pluginId, 'test-clock');
  await assert.rejects(access(marker), { code: 'ENOENT' });
  await chat.startPluginTrial({ archive });
  const staged = dirname(fileURLToPath(await readFile(marker, 'utf8')));
  await assert.rejects(access(join(staged, 'extra.txt')), { code: 'ENOENT' });
  assert.ok((await chat.pluginUi('desktop')).items.some((item) => item.pluginId === 'test-clock'));
  assert.equal((await chat.pluginRequest('test-clock', 'GET', '/status')).accountId, 'owner');
  await chat.stopPluginTrial('test-clock');
  await assert.rejects(access(staged), { code: 'ENOENT' });
});
