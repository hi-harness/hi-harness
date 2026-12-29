import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { testDirectory } from '../support/test-directory.mjs';
import {
  desktopWorkspace,
  useDesktopHistory,
} from '../../distributions/local-host/dist/desktop-workspace.js';

const desktop = (title, run) =>
  test(title, { skip: !['darwin', 'win32'].includes(process.platform) }, async (t) => {
    const home = await testDirectory('desktop-data-');
    const windows = process.platform === 'win32';
    const variable = windows ? 'LOCALAPPDATA' : 'HOME';
    const original = process.env[variable];
    process.env[variable] = home;
    t.after(() => {
      if (original === undefined) delete process.env[variable];
      else process.env[variable] = original;
    });
    const parent = windows ? home : join(home, 'Library/Application Support');
    const legacy = windows ? join(parent, 'Example/workspaces/team') : join(parent, 'Example');
    const base = windows ? join(parent, 'hiharness/workspaces/public') : join(parent, 'hiharness');
    const profile = 'org-' + 'a'.repeat(32);
    const directory = join(base, profile);
    const source = {
      registry: 'https://registry.example.com/',
      packageName: '@team/hh-organization-' + process.platform + '-' + process.arch,
    };
    const bundle = {
      reference: { profile, source, publisher: 'publisher' },
      manifest: { desktopWorkspace: { application: 'Example', workspace: 'team', ...source } },
    };
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const config = {
      version: 1,
      accounts: [
        { accountId: 'local-user', tenantId: 'desktop-' + randomUUID(), token: 'old-token' },
      ],
      storage: { dataRoot: 'data' },
      agent: { provider: 'local', config: { workspaceRoot: 'workspaces' } },
    };
    const prepare = async () => {
      await mkdir(legacy, { recursive: true, mode: 0o700 });
      await writeFile(join(legacy, 'hh.json'), JSON.stringify(config));
      await writeFile(join(legacy, 'ingestion.json'), JSON.stringify({ team: {} }));
    };
    await run({ legacy, base, config, bundle, directory, prepare });
  });

desktop(
  'only the compatible installed desktop shares data paths and the existing tenant',
  async ({ legacy, config, bundle, directory, prepare }) => {
    await prepare();
    assert.equal(await desktopWorkspace(directory, { ...bundle, manifest: {} }), undefined);
    assert.equal(
      await desktopWorkspace(join(directory, 'sandbox', bundle.reference.profile), bundle),
      undefined,
    );
    const workspace = await desktopWorkspace(directory, bundle);
    assert.equal(workspace.root, legacy);
    const selected = structuredClone(config);
    selected.accounts = [{ accountId: 'local-user', token: 'new-token', tenantId: 'other' }];
    useDesktopHistory(selected, workspace);
    assert.equal(selected.storage.dataRoot, join(legacy, 'data'));
    assert.equal(selected.agent.config.workspaceRoot, join(legacy, 'workspaces'));
    assert.deepEqual(selected.accounts, [{ ...config.accounts[0], token: 'new-token' }]);
    const other = {
      ...bundle,
      reference: { ...bundle.reference, publisher: 'other', profile: 'org-' + 'b'.repeat(32) },
    };
    await assert.rejects(
      desktopWorkspace(join(directory, '..', other.reference.profile), other),
      /workspace_changed/,
    );
    await rename(join(legacy, 'hh.json'), join(legacy, 'saved.json'));
    await assert.rejects(desktopWorkspace(directory, bundle), /workspace_changed/);
  },
);

desktop(
  'a later installation cannot silently replace an existing isolated history',
  async ({ prepare, directory, bundle }) => {
    assert.equal(await desktopWorkspace(directory, bundle), undefined);
    await prepare();
    assert.equal(await desktopWorkspace(directory, bundle), undefined);
  },
);

desktop(
  'a linked data directory cannot point an organization at the personal database',
  async ({ prepare, legacy, base, bundle, directory }) => {
    await prepare();
    await symlink(base, join(legacy, 'data'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(desktopWorkspace(directory, bundle), /workspace_invalid/);
  },
);
