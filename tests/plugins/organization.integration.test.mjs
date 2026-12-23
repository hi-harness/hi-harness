import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { readFile, writeFile, symlink, unlink } from 'node:fs/promises';
import { testDirectory } from '../support/test-directory.mjs';
import { checkPackagePaths } from '@hi-harness/fs';
import { createOrganizationArchive } from '../../packages/plugin-sdk/dist/validate.js';
import {
  changeOrganization,
  finishOrganizationStartup,
  inspectOrganization,
  loadInstalledPlugins,
  openOrganization,
  organizationState,
} from '../../packages/plugin-sdk/dist/index.js';

const metadata = {
  format: 1,
  id: 'team',
  name: 'Team',
  version: '1.0.0',
  platform: process.platform,
  arch: process.arch,
  permissions: ['login', 'channels'],
  runtimeApi: '^1.0.0',
  desktop: {
    providerId: 'example',
    channelId: 'sample',
    workbenchPluginId: 'panel',
    channels: ['sample'],
    decision: { enabled: false },
  },
};
const plugins = ['sample', 'panel'].map((id, index) => ({
  manifest: {
    id,
    kind: index ? 'extension' : 'channel',
    version: '1.0.0',
    implementation: 'implemented',
    contractVersion: 1,
  },
  module: 'runtime/entry.mjs',
  export: 'activate',
}));
const files = {
  'catalog.json': Buffer.from(JSON.stringify({ version: 1, plugins })),
  'presentation.js': Buffer.from('window.initialized = true;'),
  'runtime/entry.mjs': Buffer.from('throw new Error("must never execute during inspection")'),
};
const pair = generateKeyPairSync('ed25519');
async function fixture() {
  const root = await testDirectory('org-');
  await writeFile(
    join(root, 'organization.pub'),
    pair.publicKey.export({ format: 'pem', type: 'spki' }),
  );
  const pack = async (data = {}, key = pair.privateKey) => {
    const archive = join(root, 'test.hhpack');
    await writeFile(archive, createOrganizationArchive({ ...metadata, ...data }, files, [], key));
    return archive;
  };
  async function install(version) {
    const archive = await pack({ version });
    const { ref } = await inspectOrganization(root, archive);
    return changeOrganization(root, 'install', (await organizationState(root)).generation, {
      archive,
      revision: ref.revision,
    });
  }
  return { root, pack, install };
}
test('organization rejects untrusted signatures, incompatible runtime, platform and unsafe paths', async () => {
  const { root, pack } = await fixture();
  await assert.rejects(
    inspectOrganization(root, await pack({}, generateKeyPairSync('ed25519').privateKey)),
    /signature_invalid/,
  );
  await assert.rejects(
    inspectOrganization(root, await pack({ arch: 'different' })),
    /platform_mismatch/,
  );
  await assert.rejects(
    inspectOrganization(root, await pack({ runtimeApi: '^22.0.0' })),
    /Runtime API/,
  );
  for (const path of [
    '../bad',
    '/bad',
    'C:/bad',
    'bad\\name',
    'bad/.',
    'foo/NUL',
    'foo/Bar.',
    '__proto__',
  ])
    assert.throws(() => checkPackagePaths([{ path }]), /invalid_package_path/);
  assert.throws(
    () => checkPackagePaths([{ path: 'a/B' }, { path: 'a/b' }]),
    /invalid_package_path/,
  );
  const archive = await pack();
  await assert.rejects(
    changeOrganization(root, 'install', 'initial', { archive, revision: '0'.repeat(64) }),
    /confirmation_changed/,
  );
  assert.equal((await organizationState(root)).active, undefined);
});
test('organization install, stale actions, recovery, rollback and retained workspace', async () => {
  const { root, install } = await fixture();
  const first = await install('1.0.0');
  const workspace = join(root, first.active.profile);
  assert.equal(await openOrganization(root), undefined);
  assert.equal((await openOrganization(workspace)).ids.size, 2);
  await assert.rejects(changeOrganization(root, 'personal', 'initial'), /state_changed/);
  await finishOrganizationStartup(workspace, first.generation, false);
  assert.equal((await organizationState(root)).personal, true);
  const retry = await changeOrganization(
    root,
    'enable',
    (await organizationState(root)).generation,
  );
  await finishOrganizationStartup(workspace, retry.generation, true);
  const update = await install('1.1.0');
  assert.equal(update.active.profile, first.active.profile);
  await finishOrganizationStartup(workspace, first.generation, true);
  assert.equal((await organizationState(root)).pending, true);
  await finishOrganizationStartup(workspace, update.generation, false);
  assert.deepEqual((await organizationState(root)).active, first.active);
  const next = await install('1.1.0');
  await finishOrganizationStartup(workspace, next.generation, true);
  await assert.rejects(install('1.0.0'), /upgrade_required/);
  const previous = await changeOrganization(
    root,
    'rollback',
    (await organizationState(root)).generation,
  );
  assert.equal(previous.active.version, '1.0.0');
  await finishOrganizationStartup(workspace, previous.generation, true);
  const personal = await changeOrganization(
    root,
    'personal',
    (await organizationState(root)).generation,
  );
  await assert.rejects(openOrganization(workspace), /inactive/);
  const removed = await changeOrganization(root, 'uninstall', personal.generation);
  assert.equal(removed.active, undefined);
  assert.equal(removed.previous, undefined);
  assert.equal(removed.personal, true);
});
test('organization verifies every file before loading, merges without replacing public IDs', async () => {
  const { root, install } = await fixture();
  const state = await install('1.0.0');
  const workspace = join(root, state.active.profile);
  const organization = await openOrganization(workspace);
  const catalog = join(root, 'public.json');
  await writeFile(catalog, JSON.stringify({ version: 1, plugins }));
  await assert.rejects(
    loadInstalledPlugins(catalog, () => '', { organization }),
    /Duplicate installed plugin ID/,
  );
  const target = join(organization.root, 'runtime/entry.mjs');
  const original = await readFile(target);
  await writeFile(target, 'modified');
  await assert.rejects(openOrganization(workspace), /integrity_failed/);
  if (process.platform !== 'win32') {
    await unlink(target);
    await writeFile(join(root, 'untrusted'), original);
    await symlink(join(root, 'untrusted'), target);
    await assert.rejects(openOrganization(workspace), /integrity_failed/);
  }
});
