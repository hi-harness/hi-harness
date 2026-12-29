import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { readLocalConfigText, resolveCanonicalPath, updatePrivateTextFile } from '@hi-harness/fs';
import type { OrganizationBundle } from '@hi-harness/plugin-sdk';
import type { HhConfigFile } from '@hi-harness/runtime-service';
import { z } from 'zod';

const bindingPath = (directory: string) => join(directory, 'desktop-history.json');

export async function sharesDesktopHistory(directory: string) {
  const text = await readLocalConfigText(bindingPath(directory), { optional: true });
  return text !== undefined && text !== 'null';
}

const desktop = z.object({
  version: z.literal(1),
  storage: z.object({ dataRoot: z.literal('data') }),
  databasePath: z.undefined(),
  accounts: z.tuple([
    z.object({
      tenantId: z.string().regex(/^desktop-[a-f0-9-]{36}$/),
      accountId: z.literal('local-user'),
    }),
  ]),
  agent: z.object({
    provider: z.literal('local'),
    config: z.object({ workspaceRoot: z.literal('workspaces') }),
  }),
});

// A distribution can opt in to its existing desktop's data layout. A custom launch
// directory (including a test profile) must never resolve into live app data.
export async function desktopWorkspace(directory: string, bundle: OrganizationBundle) {
  const { source, profile, publisher } = bundle.reference;
  const declaration = bundle.manifest.desktopWorkspace;
  if (!source || !declaration || basename(directory) !== profile) return;
  const { application, workspace } = declaration;
  const windows = process.platform === 'win32';
  if (!windows && process.platform !== 'darwin') return;
  const home = windows ? process.env.LOCALAPPDATA : join(homedir(), 'Library/Application Support');
  if (!home) return;
  const base = dirname(directory);
  if (
    base !== (windows ? join(home, 'hiharness', 'workspaces', 'public') : join(home, 'hiharness'))
  )
    return;
  const bindingFile = bindingPath(directory);
  const binding = await readLocalConfigText(bindingFile, { optional: true });
  if (binding === 'null') return;
  const components = windows ? [application, 'workspaces', workspace] : [application];
  const root = join(home, ...components);
  if (root.toLowerCase() === base.toLowerCase()) throw new Error('organization_workspace_conflict');
  const canonicalHome = await resolveCanonicalPath(home);
  for (const part of ['', 'data', 'workspaces', 'runtime-workspace', 'hh.json', 'ingestion.json']) {
    if ((await resolveCanonicalPath(join(root, part))) !== join(canonicalHome, ...components, part))
      throw new Error('organization_workspace_invalid');
  }
  const config = await readLocalConfigText(join(root, 'hh.json'), { optional: true });
  if (config === undefined) {
    // Do not silently switch databases if the other app is installed or removed later.
    await bindOnce(bindingFile, 'null');
    return;
  }
  const historical = desktop.parse(JSON.parse(config));
  const ingestion = await readLocalConfigText(join(root, 'ingestion.json'), { optional: true });
  if (!ingestion || !Object.hasOwn(JSON.parse(ingestion), workspace))
    throw new Error('organization_workspace_mismatch');

  // Keep the first approved package identity across reinstalls. A different registry,
  // package or organization can never take over the same desktop history.
  const tenantId = historical.accounts[0].tenantId;
  const selection = JSON.stringify({ application, workspace, tenantId });
  if (binding !== undefined && binding !== selection)
    throw new Error('organization_workspace_changed');
  await bindOnce(join(root, 'organization-owner.json'), JSON.stringify({ publisher, profile }));
  if (binding === undefined) await bindOnce(bindingFile, selection);
  return { root, tenantId };
}

async function bindOnce(file: string, expected: string) {
  if ((await readLocalConfigText(file, { optional: true })) === expected) return;
  await updatePrivateTextFile(file, (previous) => {
    if (previous !== undefined && previous !== expected)
      throw new Error('organization_workspace_changed');
    return expected;
  });
}

// Apply the data paths to the worker's in-memory configuration only. The local
// gateway token, listener, launch state and telemetry stay with their owning desktop.
export function useDesktopHistory(
  file: HhConfigFile,
  workspace: { root: string; tenantId: string },
) {
  const device = file.accounts?.[0];
  if (
    !device ||
    device.accountId !== 'local-user' ||
    file.accounts?.length !== 1 ||
    file.agent?.provider !== 'local' ||
    file.databasePath !== undefined
  )
    throw new Error('organization_device_invalid');
  file.accounts = [{ ...device, tenantId: workspace.tenantId }];
  file.storage = { ...file.storage, dataRoot: join(workspace.root, 'data') };
  file.agent = {
    ...file.agent,
    config: { ...file.agent.config, workspaceRoot: join(workspace.root, 'workspaces') },
  };
}
