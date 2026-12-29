import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, readFile, writeFile, symlink, unlink, stat } from 'node:fs/promises';
import { testDirectory } from '../support/test-directory.mjs';
import { checkPackagePaths, readNpmArchive, readOrganizationNpmArchive } from '@hi-harness/fs';
import { organizationCommand } from '../../distributions/local-host/dist/organization.js';
import {
  createOrganizationArchive,
  createNpmOrganizationArchive,
} from '../../packages/plugin-sdk/dist/validate.js';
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
    ...(index
      ? {
          name: 'Dashboard',
          localization: {
            defaultLocale: 'en',
            translations: {
              'zh-CN': { name: '面板', description: 'Translation for a different screen' },
              fr: { name: ' ' },
            },
          },
        }
      : {}),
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

test('the package manager shows verified contents in personal mode and keeps recovery available on failure', async () => {
  const { root, install } = await fixture();
  const status = () => organizationCommand(root, { action: 'status' });
  assert.deepEqual(await status(), await organizationState(root));
  await assert.rejects(organizationCommand(root, { action: 'check' }), /not_installed/);
  const installed = await install('1.0.0');
  const personal = await changeOrganization(root, 'personal', installed.generation);
  assert.deepEqual(await status(), {
    ...personal,
    details: {
      name: 'Team',
      permissions: ['login', 'channels'],
      plugins: [
        { id: 'sample', name: 'sample', kind: 'channel' },
        {
          id: 'panel',
          name: 'Dashboard',
          kind: 'extension',
          localization: {
            defaultLocale: 'en',
            translations: { 'zh-CN': { name: '面板' } },
          },
        },
      ],
      online: false,
    },
  });
  await writeFile(
    join(root, '.organizations', installed.active.revision, 'presentation.js'),
    'modified',
  );
  assert.deepEqual(await status(), personal);
  const removed = await organizationCommand(root, {
    action: 'uninstall',
    generation: personal.generation,
  });
  assert.equal(removed.active, undefined);
});

const source = {
  registry: 'https://registry.example.org/npm/',
  packageName: '@sample/hh-organization-' + process.platform + '-' + process.arch,
};
const mirror = { ...source, registry: 'https://mirror.example.org/team/' };

async function npmRelease(
  version,
  { origin = source, manifest = {}, pkg = {}, extra = false } = {},
) {
  const cwd = await testDirectory('org-npm-');
  const folder = join(cwd, 'package');
  await mkdir(folder);
  const archive = createNpmOrganizationArchive(
    { ...metadata, format: 2, version, ...manifest },
    files,
    [],
  );
  await writeFile(join(folder, 'organization.hhpack'), archive);
  await writeFile(
    join(folder, 'package.json'),
    JSON.stringify({
      name: origin.packageName,
      version,
      scripts: { preinstall: 'exit 1' },
      ...pkg,
    }),
  );
  if (extra) await writeFile(join(folder, 'untrusted.js'), 'throw new Error("not allowed")');
  await promisify(execFile)('tar', ['-czf', 'team.tgz', 'package'], {
    cwd,
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const bytes = await readFile(join(cwd, 'team.tgz'));
  const dist = {
    tarball: origin.registry + 'team/-/team-' + version + '.tgz',
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  };
  const packument = {
    name: origin.packageName,
    'dist-tags': { latest: version },
    versions: { [version]: { name: origin.packageName, version, dist } },
  };
  const metadataUrl = origin.registry + origin.packageName.replace('/', '%2f');
  return { bytes, dist, packument, metadataUrl };
}

function registry(t, release) {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    // Some private registries only serve JSON packuments and use a custom media type for tarballs.
    const accept = new Headers(options.headers).get('accept');
    if (String(url) === release.metadataUrl)
      return accept.includes('application/json')
        ? Response.json(release.packument)
        : new Response(null, { status: 406 });
    if (String(url) === release.dist.tarball)
      return accept.includes('*/*')
        ? new Response(release.bytes, { headers: { 'Content-Type': 'application/x-gzip' } })
        : new Response(null, { status: 406 });
    throw new Error('unexpected download');
  });
  return {
    fetch,
    set: (next) => {
      release = next;
    },
  };
}

const preview = (root, supplied) =>
  organizationCommand(root, { action: 'previewNpm', ...supplied });
const confirm = (root, { source, revision, generation }) =>
  organizationCommand(root, { action: 'installNpm', source, revision, generation });
const previewSource = (root, origin) =>
  organizationCommand(root, { action: 'previewSource', ...origin });
const changeSource = (root, { source, revision, generation }) =>
  organizationCommand(root, { action: 'changeSource', source, revision, generation });

test('npm installation pins the reviewed release without a key file, update and rollback retain its profile', async (t) => {
  const root = await testDirectory('org-install-');
  const first = await npmRelease('1.9.0');
  const { fetch, set } = registry(t, first);
  const info = await preview(root, {
    registry: 'https://REGISTRY.example.org:443/npm',
    packageName: source.packageName,
  });
  assert.deepEqual(info.source, source);
  assert.equal(info.name, 'Team');
  assert.deepEqual(info.permissions, metadata.permissions);
  assert.deepEqual(info.plugins, ['sample', 'panel']);
  assert.equal((await organizationState(root)).active, undefined);
  set(await npmRelease('1.10.0'));
  const installed = await confirm(root, info);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(installed.active.version, '1.9.0');
  assert.deepEqual(installed.active.source, source);
  await assert.rejects(confirm(root, info), /state_changed/);
  const directory = join(root, installed.active.profile);
  assert.equal((await openOrganization(directory)).manifest.format, 2);
  await finishOrganizationStartup(directory, installed.generation, true);
  const status = await organizationCommand(directory, { action: 'status' });
  assert.equal(status.details.online, true);
  const check = await organizationCommand(directory, { action: 'check' });
  assert.deepEqual(check, { version: '1.10.0', available: true, revision: info.revision });
  assert.equal(fetch.mock.callCount(), 3);
  const update = await preview(directory);
  const upgraded = await confirm(directory, update);
  assert.equal(upgraded.active.version, check.version);
  assert.equal(upgraded.active.profile, installed.active.profile);
  assert.equal(fetch.mock.callCount(), 5);
  await assert.rejects(preview(directory), /upgrade_required/);
  set(first);
  await assert.rejects(preview(directory), /upgrade_required/);
  assert.equal(fetch.mock.callCount(), 7);
  const previous = await organizationCommand(directory, {
    action: 'rollback',
    generation: upgraded.generation,
  });
  assert.deepEqual(previous.active, installed.active);
  for (const {
    arguments: [url, options],
  } of fetch.mock.calls) {
    assert.ok(String(url).startsWith(source.registry));
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(new Headers(options.headers).has('authorization'), false);
  }
});

test('confirmation binds the approved source, generation and cached contents, and blocks a package switch', async (t) => {
  const root = await testDirectory('org-confirm-');
  const { fetch, set } = registry(t, await npmRelease('1.0.0'));
  const first = await preview(root, source);
  const other = { ...source, packageName: 'other' };
  await assert.rejects(confirm(root, { ...first, source: other }), /confirmation_changed/);
  await assert.rejects(
    confirm(root, { ...first, revision: '0'.repeat(64) }),
    /confirmation_changed/,
  );
  const manifest = join(root, '.organizations', first.revision, 'manifest.json');
  await writeFile(manifest, '{}');
  await assert.rejects(confirm(root, first), /reference_invalid/);
  assert.equal((await organizationState(root)).active, undefined);
  const installed = await confirm(root, await preview(root, source));
  await assert.rejects(preview(root, other), /publisher_changed/);
  await assert.rejects(
    preview(root, { ...source, registry: 'https://other.example.org/' }),
    /publisher_changed/,
  );
  assert.equal(fetch.mock.callCount(), 4);
  set(await npmRelease('1.0.1', { manifest: { id: 'other' } }));
  await assert.rejects(preview(root), /publisher_changed/);
  assert.deepEqual(await organizationState(root), installed);
  await writeFile(manifest, '{}');
  await assert.rejects(openOrganization(join(root, installed.active.profile)), /reference_invalid/);
  assert.equal((await organizationCommand(root, { action: 'status' })).details, undefined);
});

test('switching registries keeps shared history and follows the new source for future updates', async (t) => {
  const root = await testDirectory('org-mirror-');
  const release = (origin, version, application = 'ExampleDesktop') =>
    npmRelease(version, {
      origin,
      manifest: {
        desktop: { ...metadata.desktop, providerId: 'sample' },
        desktopWorkspace: { application, workspace: 'sample', ...origin },
      },
    });
  const { set } = registry(t, await release(source, '1.0.0'));
  const first = await confirm(root, await preview(root, source));
  const directory = join(root, first.active.profile);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const binding = join(directory, 'desktop-history.json');
  const history = JSON.stringify({
    application: 'ExampleDesktop',
    workspace: 'sample',
    tenantId: 'desktop-00000000-0000-4000-8000-000000000001',
  });
  await writeFile(binding, history);
  await finishOrganizationStartup(directory, first.generation, true);
  const before = await organizationState(root);

  set(await release(mirror, '1.1.0', 'OtherDesktop'));
  await assert.rejects(previewSource(directory, mirror));
  set(
    await npmRelease('1.1.0', {
      origin: mirror,
      manifest: { desktop: { ...metadata.desktop, providerId: 'sample' } },
    }),
  );
  await assert.rejects(previewSource(directory, mirror));
  set(await release(mirror, '1.0.0'));
  const review = await previewSource(directory, mirror);
  assert.deepEqual(review.previousSource, source);
  assert.deepEqual(review.source, mirror);
  assert.equal(review.workspaceApplication, 'ExampleDesktop');
  assert.deepEqual(await organizationState(root), before);
  const switched = await changeSource(directory, review);
  assert.equal(switched.active.profile, first.active.profile);
  assert.equal(switched.active.publisher, first.active.publisher);
  assert.deepEqual(switched.active.source, mirror);
  assert.deepEqual(switched.previous, first.active);
  assert.equal(switched.pending, true);
  await finishOrganizationStartup(directory, switched.generation, true);
  assert.equal((await organizationCommand(directory, { action: 'status' })).sharedHistory, true);
  assert.equal(
    (await openOrganization(directory)).manifest.desktopWorkspace.registry,
    mirror.registry,
  );

  const rolledBack = await organizationCommand(directory, {
    action: 'rollback',
    generation: (await organizationState(root)).generation,
  });
  assert.deepEqual(rolledBack.active, first.active);
  await finishOrganizationStartup(directory, rolledBack.generation, true);
  const retried = await changeSource(directory, await previewSource(directory, mirror));
  await finishOrganizationStartup(directory, retried.generation, true);
  set(await release(mirror, '1.1.0'));
  const check = await organizationCommand(directory, { action: 'check' });
  assert.equal(check.available, true);
  const updated = await confirm(directory, await preview(directory));
  assert.equal(updated.active.version, '1.1.0');
  assert.deepEqual(updated.active.source, mirror);
  assert.equal(updated.active.profile, first.active.profile);
  assert.equal(updated.active.publisher, first.active.publisher);
  assert.equal(await readFile(binding, 'utf8'), history);
  await finishOrganizationStartup(directory, updated.generation, true);
  const current = await organizationState(root);
  await changeOrganization(root, 'uninstall', current.generation);
  set(await release(mirror, '1.1.0', 'OtherDesktop'));
  await assert.rejects(preview(root, mirror));
  set(await release(mirror, '1.1.0'));
  const reinstalled = await confirm(root, await preview(root, mirror));
  assert.deepEqual(reinstalled.active, updated.active);
  assert.equal((await organizationCommand(directory, { action: 'status' })).sharedHistory, true);
  await finishOrganizationStartup(directory, reinstalled.generation, true);
  // The outer npm package may be renamed. The inner standalone identity stays canonical.
  const alias = { ...mirror, packageName: '@sample/renamed-desktop' };
  set(
    await npmRelease('1.1.0', {
      origin: alias,
      manifest: {
        desktop: { ...metadata.desktop, providerId: 'sample' },
        desktopWorkspace: { application: 'ExampleDesktop', workspace: 'sample', ...mirror },
      },
    }),
  );
  const empty = await testDirectory('org-no-binding-');
  await assert.rejects(preview(empty, alias), /workspace_invalid/);
  await assert.rejects(preview(root, alias), /publisher_changed/);
  const renamed = await changeSource(directory, await previewSource(directory, alias));
  assert.equal(renamed.active.profile, first.active.profile);
  assert.deepEqual(renamed.active.source, alias);
  assert.equal((await organizationCommand(directory, { action: 'status' })).sharedHistory, true);
  assert.equal(
    (await openOrganization(directory)).manifest.desktopWorkspace.packageName,
    source.packageName,
  );
  assert.equal(await readFile(binding, 'utf8'), history);
});

test('renaming an npm package keeps the profile and a failed startup restores the former source', async (t) => {
  const root = await testDirectory('org-rename-');
  const { set } = registry(t, await npmRelease('1.0.0'));
  const first = await confirm(root, await preview(root, source));
  const directory = join(root, first.active.profile);
  await finishOrganizationStartup(directory, first.generation, true);
  const renamed = { ...source, packageName: '@sample/renamed' };
  set(await npmRelease('1.0.0', { origin: renamed }));
  const pinned = join(root, '.organizations', first.active.revision, 'manifest.json');
  const before = await stat(pinned);
  const review = await previewSource(directory, renamed);
  assert.equal((await stat(pinned)).ino, before.ino);
  const switched = await changeSource(directory, review);
  assert.equal(switched.active.revision, first.active.revision);
  assert.equal(switched.active.profile, first.active.profile);
  assert.deepEqual(switched.active.source, renamed);
  await finishOrganizationStartup(directory, switched.generation, true);

  const next = { ...mirror, packageName: '@sample/rebranded' };
  set(await npmRelease('2.0.0', { origin: next }));
  const changed = await changeSource(directory, await previewSource(directory, next));
  assert.deepEqual(changed.active.source, next);
  assert.equal(changed.active.version, '2.0.0');
  assert.equal(changed.active.profile, first.active.profile);
  await finishOrganizationStartup(directory, changed.generation, false);
  const restored = await organizationState(root);
  assert.deepEqual(restored.active, switched.active);
  assert.equal(restored.personal, false);
  assert.deepEqual((await openOrganization(directory)).reference.source, renamed);
});

test('source changes require compatible releases and a separate, current confirmation', async (t) => {
  const root = await testDirectory('org-source-review-');
  const { set } = registry(t, await npmRelease('1.0.0'));
  await assert.rejects(previewSource(root, source));
  const first = await confirm(root, await preview(root, source));
  const directory = join(root, first.active.profile);
  await finishOrganizationStartup(directory, first.generation, true);
  const before = await organizationState(root);
  set(await npmRelease('0.9.0', { origin: mirror }));
  await assert.rejects(previewSource(root, mirror));
  for (const manifest of [
    { id: 'other' },
    { desktop: { ...metadata.desktop, providerId: 'another' } },
    {
      desktop: { ...metadata.desktop, providerId: 'sample' },
      desktopWorkspace: { ...mirror, application: 'ExampleDesktop', workspace: 'sample' },
    },
  ]) {
    set(await npmRelease('1.1.0', { origin: mirror, manifest }));
    await assert.rejects(previewSource(root, mirror));
  }
  set(await npmRelease('1.1.0'));
  await assert.rejects(changeSource(root, await preview(root)));
  set(await npmRelease('1.1.0', { origin: mirror }));
  await assert.rejects(preview(root, mirror));
  const review = await previewSource(root, mirror);
  await assert.rejects(confirm(root, review));
  await assert.rejects(changeSource(root, { ...review, source }));
  await assert.rejects(changeSource(root, { ...review, revision: '0'.repeat(64) }));
  await writeFile(join(root, '.organizations', review.revision, 'presentation.js'), 'modified');
  await assert.rejects(changeSource(root, review));
  assert.deepEqual(await organizationState(root), before);
  const fresh = await previewSource(root, mirror);
  const personal = await changeOrganization(root, 'personal', before.generation);
  await assert.rejects(changeSource(root, fresh));
  assert.deepEqual(await organizationState(root), personal);
  const changed = await changeSource(root, await previewSource(root, mirror));
  assert.equal(changed.personal, true);
  assert.equal(changed.pending, false);
  assert.deepEqual(changed.active.source, mirror);
  const restored = await changeOrganization(root, 'rollback', changed.generation);
  assert.deepEqual(restored.active.source, source);
  assert.equal(restored.personal, true);
  assert.equal(restored.pending, false);
  set(await npmRelease('1.1.0'));
  const updated = await confirm(root, await preview(root));
  assert.equal(updated.personal, true);
  assert.equal(updated.pending, false);
  const enabled = await changeOrganization(root, 'enable', updated.generation);
  assert.equal(enabled.pending, true);
  assert.equal(enabled.personal, false);
});

test('only an explicitly reviewed, source-bound npm package can use a desktop workspace', async (t) => {
  const root = await testDirectory('org-shared-');
  const declaration = { ...source, application: 'ExampleDesktop', workspace: 'sample' };
  const shared = {
    desktop: { ...metadata.desktop, providerId: 'sample' },
    desktopWorkspace: declaration,
  };
  for (const invalid of [
    { application: '../Other' },
    { application: 'CON' },
    { workspace: 'other' },
    { packageName: '@sample/different' },
  ])
    assert.throws(() =>
      createNpmOrganizationArchive(
        {
          ...metadata,
          ...shared,
          format: 2,
          desktopWorkspace: { ...declaration, ...invalid },
        },
        files,
        [],
      ),
    );
  assert.throws(
    () => createOrganizationArchive({ ...metadata, ...shared }, files, [], pair.privateKey),
    /workspace_invalid/,
  );
  const { set } = registry(
    t,
    await npmRelease('1.0.0', {
      manifest: {
        ...shared,
        desktopWorkspace: { ...declaration, registry: 'https://other.example.org' },
      },
    }),
  );
  await assert.rejects(preview(root, source), /workspace_invalid/);

  set(await npmRelease('1.0.0'));
  const isolated = await preview(root, source);
  assert.equal(isolated.workspaceApplication, undefined);
  const first = await confirm(root, isolated);
  set(await npmRelease('2.0.0', { manifest: shared }));
  await assert.rejects(preview(root), /workspace_changed/);
  await changeOrganization(root, 'uninstall', first.generation);
  const approved = await preview(root, source);
  assert.equal(approved.workspaceApplication, 'ExampleDesktop');
  const installed = await confirm(root, approved);
  assert.equal(installed.active.workspaceApplication, undefined);
  const directory = join(root, installed.active.profile);
  assert.deepEqual((await openOrganization(directory)).manifest.desktopWorkspace, declaration);
  set(
    await npmRelease('2.0.1', {
      manifest: { ...shared, desktopWorkspace: { ...declaration, application: 'Other' } },
    }),
  );
  await assert.rejects(preview(root), /workspace_changed/);
  set(await npmRelease('2.0.1'));
  await assert.rejects(preview(root), /workspace_changed/);
  set(await npmRelease('2.0.1', { manifest: shared }));
  const updated = await confirm(root, await preview(root));
  assert.equal(updated.active.version, '2.0.1');

  // A retained cache entry must not bypass the workspace decision by becoming a rollback target.
  await writeFile(
    join(root, 'organization-state.json'),
    JSON.stringify({ ...updated, previous: first.active }),
  );
  await assert.rejects(
    changeOrganization(root, 'rollback', updated.generation),
    /workspace_changed/,
  );
  await finishOrganizationStartup(directory, updated.generation, false);
  const recovered = await organizationState(root);
  assert.equal(recovered.personal, true);
  assert.deepEqual(recovered.active, updated.active);
});

test('registry checks reject invalid sources and metadata without requesting credentials or falling back', async (t) => {
  const root = await testDirectory('org-registry-');
  const release = await npmRelease('1.0.0');
  const responses = [];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (const invalid of [
    { registry: 'http://registry.example.org' },
    { registry: 'https://user:secret@registry.example.org/' },
    { registry: 'https://registry.example.org/?access=secret' },
    { packageName: '../other' },
    { packageName: 'name@1.2.3' },
    { tag: 'beta' },
  ])
    await assert.rejects(preview(root, { ...source, ...invalid }));
  assert.equal(fetch.mock.callCount(), 0);
  responses.push(
    Response.json({ ...release.packument, name: 'other' }),
    Response.json({ ...release.packument, 'dist-tags': { latest: '1.0.0-beta.1' } }),
    new Response(null, { status: 401 }),
    new Response(' '.repeat(2 * 1024 * 1024) + JSON.stringify(release.packument)),
  );
  for (const tarball of [
    'https://other.example.org/team.tgz',
    source.registry + '../other/team.tgz',
    'http://registry.example.org/npm/team.tgz',
  ]) {
    release.dist.tarball = tarball;
    responses.push(Response.json(release.packument));
  }
  const count = responses.length;
  for (let attempt = 0; attempt < count; attempt++)
    await assert.rejects(preview(root, source), /update_unavailable/);
  assert.equal(fetch.mock.callCount(), count);
  assert.equal((await organizationState(root)).active, undefined);
});

test('only the inner organization archive can exceed the ordinary npm file limit', async () => {
  const cwd = await testDirectory('org-limit-');
  const directory = join(cwd, 'package');
  await mkdir(directory);
  // All-zero input can hit tar's decompression ratio guard before the file size check.
  const data = Buffer.alloc(8 * 1024 * 1024 + 1, '0123456789abcdef');
  await writeFile(join(directory, 'organization.hhpack'), data);
  const pack = async () => {
    await promisify(execFile)('tar', ['-czf', 'large.tgz', 'package'], {
      cwd,
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    return readFile(join(cwd, 'large.tgz'));
  };
  const files = await readOrganizationNpmArchive(await pack());
  assert.equal(files.get('organization.hhpack').length, data.length);
  await assert.rejects(readNpmArchive(join(cwd, 'large.tgz')), /validation limits/);
  await writeFile(join(directory, 'package.json'), data);
  await assert.rejects(readOrganizationNpmArchive(await pack()), /validation limits/);
});

test('npm previews reject tampering, extra files, mismatched identities, versions and platforms', async (t) => {
  const root = await testDirectory('org-archive-');
  const corrupt = await npmRelease('1.0.0');
  corrupt.bytes[0] ^= 1;
  const { set } = registry(t, corrupt);
  await assert.rejects(preview(root, source), /integrity_failed/);
  for (const [options, failure] of [
    [{ pkg: { name: 'other' } }, /package_changed/],
    [{ manifest: { version: '1.0.1' } }, /package_changed/],
    [{ manifest: { arch: 'different' } }, /platform_mismatch/],
    [{ extra: true }, /archive entry/],
  ]) {
    set(await npmRelease('1.0.0', options));
    await assert.rejects(preview(root, source), failure);
  }
  assert.equal((await organizationState(root)).active, undefined);
});
