import { createHash, createPublicKey, randomUUID, verify, sign, type KeyObject } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import { z } from 'zod';
import {
  checkPackagePaths,
  publishPackageTree,
  readLocalConfigText,
  readPrivateBytesFile,
  updatePrivateTextFile,
  verifyPackageTree,
} from '@hi-harness/fs';
import { organizationEntries } from './loader.js';
import { checkPluginRuntimeApi } from './runtime-compatibility.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const version = z
  .string()
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  .max(40);
const manifestSchema = z.strictObject({
  format: z.literal(1),
  id,
  version,
  runtimeApi: z.string().min(1),
  platform: z.string(),
  arch: z.string(),
  name: z.string().min(1).max(80),
  permissions: z
    .array(
      z.enum([
        'login',
        'models',
        'channels',
        'conversation',
        'skills',
        'shell',
        'memory',
        'diagnostics',
        'telemetry',
      ]),
    )
    .min(1)
    .max(9)
    .refine(
      (items) =>
        items.includes('login') &&
        items.includes('channels') &&
        new Set(items).size === items.length,
    ),
  desktop: z.strictObject({
    providerId: id,
    channelId: id,
    workbenchPluginId: id,
    skillSource: id.optional(),
    tabbedConnectionDetails: z.array(id).optional(),
    petGalleryUrl: z.url().optional(),
    channels: z.array(id),
    decision: z.json(),
    messages: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  }),
  files: z
    .array(z.strictObject({ path: z.string(), sha256: digest, executable: z.boolean().optional() }))
    .min(1)
    .max(10000),
});
const reference = z.strictObject({
  id,
  version,
  revision: digest,
  publisher: digest,
  profile: z.string().regex(/^org-[0-9a-f]{32}$/),
});
const stateSchema = z.strictObject({
  active: reference.optional(),
  previous: reference.optional(),
  personal: z.boolean(),
  pending: z.boolean(),
  generation: z.string(),
});
type Reference = z.infer<typeof reference>;
type State = z.infer<typeof stateSchema>;
export type OrganizationBundle = {
  root: string;
  catalog: unknown;
  manifest: z.infer<typeof manifestSchema>;
  reference: Reference;
  ids: ReadonlySet<string>;
};
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const decode = (bytes: Uint8Array) =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
const stateFile = (base: string) => join(base, 'organization-state.json');
const bundleRoot = (base: string, ref: Reference) => join(base, '.organizations', ref.revision);
const maxArchive = 256 * 1024 * 1024;
const maxManifest = 4 * 1024 * 1024;
const profileName = /^org-[a-f0-9]{32}$/;
export function organizationBase(directory: string) {
  return profileName.test(basename(directory)) ? dirname(directory) : directory;
}
function parseState(text: string | undefined): State {
  return text === undefined
    ? { generation: 'initial', personal: true, pending: false }
    : stateSchema.parse(JSON.parse(text));
}
export async function organizationState(base: string) {
  return parseState(await readLocalConfigText(stateFile(base), { optional: true }));
}
async function authenticate(base: string, raw: Uint8Array, signature: Uint8Array) {
  // The application owner provisions the key outside the package, before installation.
  const pem = await readLocalConfigText(join(base, 'organization.pub'), { maxBytes: 8192 });
  const key = createPublicKey(pem!);
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, raw, key, signature))
    throw new Error('organization_signature_invalid');
  const manifest = manifestSchema.parse(decode(raw));
  if (manifest.platform !== process.platform || manifest.arch !== process.arch)
    throw new Error('organization_platform_mismatch');
  checkPluginRuntimeApi(manifest.runtimeApi);
  const publisher = sha(key.export({ type: 'spki', format: 'der' }));
  const ref = {
    id: manifest.id,
    version: manifest.version,
    revision: sha(raw),
    publisher,
    profile: 'org-' + sha(publisher + ':' + manifest.id).slice(0, 32),
  };
  const files = [
    ...manifest.files,
    { path: 'manifest.json', sha256: sha(raw) },
    { path: 'manifest.sig', sha256: sha(signature) },
  ];
  checkPackagePaths(files);
  return { manifest, ref, files };
}

function checkedCatalog(manifest: OrganizationBundle['manifest'], bytes: Uint8Array) {
  const catalog = decode(bytes);
  const entries = organizationEntries(catalog);
  const files = new Map(manifest.files.map((file) => [file.path, file.sha256]));
  const ids = new Set(entries.map((entry) => entry.manifest.id));
  if (
    ids.size !== entries.length ||
    !files.has('presentation.js') ||
    !files.has('runtime/entry.mjs') ||
    !ids.has(manifest.desktop.workbenchPluginId) ||
    !manifest.desktop.channels.includes(manifest.desktop.channelId) ||
    manifest.desktop.channels.some(
      (name) =>
        !entries.some(
          (p) => p.manifest.kind === 'channel' && (p.configurationKey ?? p.manifest.id) === name,
        ),
    )
  )
    throw new Error('organization_catalog_incomplete');
  for (const item of entries) {
    if (!files.has(item.module)) throw new Error('organization_entry_missing');
    for (const asset of item.manifest.ui?.files ?? []) {
      if (files.get('runtime/' + item.assets + '/' + asset.path) !== asset.sha256)
        throw new Error('organization_asset_invalid');
    }
  }
  return { catalog, ids };
}

async function loadReference(base: string, expected: Reference): Promise<OrganizationBundle> {
  const root = bundleRoot(base, expected);
  const raw = await readPrivateBytesFile(join(root, 'manifest.json'), maxManifest);
  const sig = await readPrivateBytesFile(join(root, 'manifest.sig'), 64);
  if (!raw || !sig) throw new Error('organization_missing');
  const { manifest, ref, files } = await authenticate(base, raw.bytes, sig.bytes);
  if (
    expected.revision !== ref.revision ||
    expected.profile !== ref.profile ||
    expected.version !== ref.version ||
    expected.id !== ref.id ||
    expected.publisher !== ref.publisher
  )
    throw new Error('organization_reference_invalid');
  await verifyPackageTree(root, files);
  const catalog = await readPrivateBytesFile(join(root, 'catalog.json'), maxManifest);
  if (!catalog) throw new Error('organization_catalog_missing');
  return { root, manifest, reference: ref, ...checkedCatalog(manifest, catalog.bytes) };
}

/** Personal installations never import organization modules, even if another profile is active. */
export async function openOrganization(directory: string): Promise<OrganizationBundle | undefined> {
  const base = organizationBase(directory);
  if (base === directory) return;
  const state = await organizationState(base);
  if (!state.active || state.personal || state.active.profile !== basename(directory))
    throw new Error('organization_inactive');
  return loadReference(base, state.active);
}

export async function inspectOrganization(base: string, archive: string) {
  const input = await readPrivateBytesFile(resolve(archive), maxArchive);
  if (!input) throw new Error('organization_archive_missing');
  let bytes = 0;
  const names = new Set<string>();
  const data = unzipSync(input.bytes, {
    filter: (file) => {
      bytes += file.originalSize;
      if (
        bytes > 512 * 1024 * 1024 ||
        names.size >= 10002 ||
        names.has(file.name) ||
        (file.name === 'manifest.json' && file.originalSize > maxManifest) ||
        file.name === '__proto__'
      )
        throw new Error('invalid_organization_archive');
      names.add(file.name);
      return true;
    },
  });
  const raw = data['manifest.json'],
    sig = data['manifest.sig'],
    catalog = data['catalog.json'];
  if (!raw || !sig || !catalog || catalog.length > maxManifest)
    throw new Error('invalid_organization_archive');
  const { manifest, ref, files } = await authenticate(base, raw, sig);
  if (
    files.length !== Object.keys(data).length ||
    files.some((file) => !Object.hasOwn(data, file.path) || sha(data[file.path]!) !== file.sha256)
  )
    throw new Error('package_integrity_failed');
  if (data['presentation.js'] && data['presentation.js'].length > 2 * 1024 * 1024)
    throw new Error('organization_presentation_too_large');
  const { ids } = checkedCatalog(manifest, catalog);
  return { manifest, ref, files, data, ids };
}

export type OrganizationAction = 'install' | 'rollback' | 'personal' | 'enable' | 'uninstall';
export async function changeOrganization(
  base: string,
  action: OrganizationAction,
  generation: string,
  install?: { archive: string; revision: string },
  validate?: (bundle: OrganizationBundle) => Promise<void>,
) {
  const candidate =
    action === 'install' && install ? await inspectOrganization(base, install.archive) : undefined;
  await updatePrivateTextFile(stateFile(base), async (text) => {
    const state = parseState(text);
    if (generation !== state.generation) throw new Error('organization_state_changed');
    const next: State = { ...state, generation: randomUUID() };
    if (action === 'uninstall') {
      delete next.active;
      delete next.previous;
      next.personal = true;
      next.pending = false;
    } else if (action === 'personal') {
      next.personal = true;
      next.pending = false;
    } else {
      let selected = state.active;
      if (action === 'install') {
        if (!candidate || candidate.ref.revision !== install?.revision)
          throw new Error('organization_confirmation_changed');
        selected = candidate.ref;
        if (state.active && selected.profile !== state.active.profile)
          throw new Error('organization_publisher_changed');
        if (state.active?.revision !== selected.revision) {
          if (state.active) {
            const installed = state.active.version.split('.').map(Number);
            const delta = selected.version
              .split('.')
              .map((part, index) => Number(part) - installed[index]!)
              .find((value) => value !== 0);
            if (!delta || delta < 0) throw new Error('organization_upgrade_required');
          }
          await publishPackageTree(bundleRoot(base, selected), candidate.files, candidate.data);
          next.previous = state.active;
        }
      } else if (action === 'rollback') {
        selected = state.previous;
        next.previous = state.active;
      } else if (action !== 'enable') throw new Error('organization_action_invalid');
      if (!selected) throw new Error('organization_not_installed');
      const bundle = await loadReference(base, selected);
      await validate?.(bundle);
      next.active = selected;
      next.personal = false;
      next.pending = true;
    }
    return JSON.stringify(next);
  });
  return organizationState(base);
}

/** Compare-and-swap prevents an old or delayed worker acknowledging another installation. */
export async function finishOrganizationStartup(
  directory: string,
  generation: string,
  ready: boolean,
) {
  const base = organizationBase(directory);
  if (base === directory) return;
  await updatePrivateTextFile(stateFile(base), (text) => {
    const state = parseState(text);
    if (
      !state.active ||
      !state.pending ||
      state.generation !== generation ||
      state.active.profile !== basename(directory)
    )
      return text!;
    if (!ready) {
      if (state.previous) {
        state.active = state.previous;
        delete state.previous;
      } else state.personal = true;
    }
    state.pending = false;
    state.generation = randomUUID();
    return JSON.stringify(state);
  });
}

export function createOrganizationArchive(
  metadata: unknown,
  files: Record<string, Uint8Array>,
  executables: readonly string[],
  key: KeyObject,
) {
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519')
    throw new Error('organization_key_invalid');
  const manifest = manifestSchema.omit({ files: true }).parse(metadata);
  const records = Object.keys(files)
    .sort()
    .map((path) => ({
      path,
      sha256: sha(files[path]!),
      ...(executables.includes(path) ? { executable: true } : {}),
    }));
  const value = manifestSchema.parse({ ...manifest, files: records });
  checkPackagePaths([
    ...records,
    { path: 'manifest.json', sha256: '' },
    { path: 'manifest.sig', sha256: '' },
  ]);
  checkedCatalog(value, files['catalog.json']!);
  const bytes = Buffer.from(JSON.stringify(value));
  return zipSync(
    { ...files, 'manifest.json': bytes, 'manifest.sig': sign(null, bytes, key) },
    { level: 6, mtime: new Date(2000, 0, 1) },
  );
}
