import { sharesDesktopHistory } from './desktop-workspace.js';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readPrivateBytesFile } from '@hi-harness/fs';
import { z } from 'zod';
import {
  changeOrganization,
  checkOrganizationUpdate,
  finishOrganizationStartup,
  inspectOrganization,
  openOrganization,
  organizationBase,
  organizationState,
  organizationStatus,
  previewNpmOrganization,
} from '@hi-harness/plugin-sdk';
import { installedPlugins } from '@hi-harness/runtime-service/launch-control';

const source = z.strictObject({ registry: z.string().min(1), packageName: z.string().min(1) });
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('desktop') }),
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.literal('check') }),
  source.extend({ action: z.literal('previewSource') }),
  z.strictObject({
    action: z.literal('previewNpm'),
    registry: z.string().optional(),
    packageName: z.string().optional(),
  }),
  z.strictObject({
    action: z.enum(['installNpm', 'changeSource']),
    source,
    revision: z.string(),
    generation: z.string(),
  }),
  z.strictObject({ action: z.literal('inspect'), archive: z.string().min(1) }),
  z.strictObject({
    action: z.literal('install'),
    archive: z.string().min(1),
    revision: z.string(),
    generation: z.string(),
  }),
  z.strictObject({
    action: z.enum(['enable', 'personal', 'rollback', 'uninstall']),
    generation: z.string(),
  }),
]);

/** Local UI / stdin only. Never accept file paths, trust keys or installs over the Gateway. */
export async function organizationCommand(directory: string, value: unknown) {
  const command = request.parse(value);
  const base = organizationBase(directory);
  if (command.action === 'status') {
    const status = await organizationStatus(base);
    if (
      status.active?.source &&
      !status.personal &&
      directory === join(base, status.active.profile) &&
      (await sharesDesktopHistory(directory))
    )
      return { ...status, sharedHistory: true };
    return status;
  }
  if (command.action === 'check') return checkOrganizationUpdate(base);
  if (command.action === 'previewSource') {
    const { registry, packageName } = command;
    return previewNpmOrganization(base, { registry, packageName }, 'changeSource');
  }
  if (command.action === 'previewNpm') {
    const { registry, packageName } = command;
    const supplied =
      registry === undefined && packageName === undefined
        ? undefined
        : source.parse({ registry, packageName });
    return previewNpmOrganization(base, supplied);
  }
  const state = await organizationState(base);
  if (command.action === 'desktop') {
    try {
      const bundle = await openOrganization(directory);
      if (!bundle) return { script: '' };
      const file = await readPrivateBytesFile(
        join(bundle.root, 'presentation.js'),
        2 * 1024 * 1024,
      );
      const record = bundle.manifest.files.find((item) => item.path === 'presentation.js');
      if (
        !file ||
        !record ||
        createHash('sha256').update(file.bytes).digest('hex') !== record.sha256
      )
        throw new Error('organization_presentation_invalid');
      const metadata = { ...bundle.manifest.desktop, ...bundle.reference };
      return {
        script:
          'window.__hhOrganization=' +
          JSON.stringify(metadata) +
          ';\n' +
          new TextDecoder('utf-8', { fatal: true }).decode(file.bytes) +
          '\n',
      };
    } catch (error) {
      await finishOrganizationStartup(directory, state.generation, false);
      throw error;
    }
  }
  if (command.action === 'inspect') {
    const { manifest, ref, ids } = await inspectOrganization(base, command.archive);
    return {
      ...ref,
      name: manifest.name,
      permissions: manifest.permissions,
      plugins: [...ids],
      generation: state.generation,
    };
  }
  return changeOrganization(
    base,
    command.action,
    command.generation,
    'revision' in command ? command : undefined,
    async (bundle) => {
      await installedPlugins(undefined, { loadPets: false, organization: bundle });
    },
  );
}
