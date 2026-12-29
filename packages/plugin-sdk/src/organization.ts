import { createHash, createPublicKey, randomUUID, verify, sign, type KeyObject } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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
import {
  isOrganizationUpgrade,
  downloadOrganizationArchive,
  latestOrganizationRelease,
  organizationSource,
  type OrganizationSource,
  organizationVersion as version,
} from './organization-update.js';
import { checkPluginRuntimeApi } from './runtime-compatibility.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const manifestSchema = z.strictObject({
  format: z.union([z.literal(1), z.literal(2)]),
  id,
  version,
  runtimeApi: z.string().min(1),
  platform: z.string(),
  arch: z.string(),
  name: z.string().min(1).max(80),
  desktopWorkspace: organizationSource
    .extend({
      application: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,62}$/),
      workspace: id,
    })
    .optional(),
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
  source: organizationSource.optional(),
  // A confirmed move changes where releases come from, not the owner of the existing profile.
  profileSource: organizationSource.optional(),
  profile: z.string().regex(/^org-[0-9a-f]{32}$/),
});
const stateSchema = z.strictObject({
  active: reference.optional(),
  previous: reference.optional(),
  // Preserve the approved source-to-profile binding across "uninstall and keep data".
  retained: z.array(reference).optional(),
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
const previewFile = (base: string) => join(base, 'organization-preview.json');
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
function registryPublisher(source: OrganizationSource) {
  return sha(JSON.stringify([source.registry, source.packageName]));
}

function validateWorkspace(
  manifest: OrganizationBundle['manifest'],
  source?: OrganizationSource,
  profileSource?: OrganizationSource,
) {
  const declaration = manifest.desktopWorkspace;
  if (!declaration) return;
  const { application, workspace, registry, packageName } = declaration;
  checkPackagePaths([{ path: application + '/' + workspace, sha256: '' }]);
  if (
    manifest.format !== 2 ||
    workspace !== manifest.desktop.providerId ||
    workspace !== manifest.desktop.channelId ||
    packageName !==
      '@' + workspace + '/hh-organization-' + manifest.platform + '-' + manifest.arch ||
    // A renamed distribution can carry the same canonical workspace identity only after
    // explicit approval from an existing profile. First installs have no profileSource.
    (source &&
      (source.registry !== registry ||
        (source.packageName !== packageName && profileSource?.packageName !== packageName)))
  )
    throw new Error('organization_workspace_invalid');
}

async function authenticate(
  base: string,
  raw: Uint8Array,
  trust: Uint8Array | OrganizationSource,
  profileSource?: OrganizationSource,
) {
  let publisher: string;
  if (trust instanceof Uint8Array) {
    if (profileSource) throw new Error('organization_reference_invalid');
    // Existing format-1 installations retain their original publisher and profile.
    const pem = await readLocalConfigText(join(base, 'organization.pub'), { maxBytes: 8192 });
    const key = createPublicKey(pem!);
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, raw, key, trust))
      throw new Error('organization_signature_invalid');
    publisher = sha(key.export({ type: 'spki', format: 'der' }));
  } else {
    publisher = registryPublisher(profileSource ?? trust);
  }
  const manifest = manifestSchema.parse(decode(raw));
  if (manifest.format !== (trust instanceof Uint8Array ? 1 : 2))
    throw new Error('organization_format_invalid');
  if (manifest.platform !== process.platform || manifest.arch !== process.arch)
    throw new Error('organization_platform_mismatch');
  validateWorkspace(manifest, trust instanceof Uint8Array ? undefined : trust, profileSource);
  checkPluginRuntimeApi(manifest.runtimeApi);
  const ref: Reference = {
    id: manifest.id,
    version: manifest.version,
    revision: sha(raw),
    publisher,
    ...(trust instanceof Uint8Array ? {} : { source: trust }),
    ...(profileSource && !isDeepStrictEqual(profileSource, trust) ? { profileSource } : {}),
    profile: 'org-' + sha(publisher + ':' + manifest.id).slice(0, 32),
  };
  const files = [
    ...manifest.files,
    { path: 'manifest.json', sha256: ref.revision },
    ...(trust instanceof Uint8Array ? [{ path: 'manifest.sig', sha256: sha(trust) }] : []),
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

async function loadManifest(base: string, expected: Reference) {
  const root = bundleRoot(base, expected);
  const raw = await readPrivateBytesFile(join(root, 'manifest.json'), maxManifest);
  const trust =
    expected.source ?? (await readPrivateBytesFile(join(root, 'manifest.sig'), 64))?.bytes;
  if (!raw || !trust) throw new Error('organization_missing');
  if (sha(raw.bytes) !== expected.revision) throw new Error('organization_reference_invalid');
  const { manifest, ref, files } = await authenticate(
    base,
    raw.bytes,
    trust,
    expected.profileSource,
  );
  if (
    expected.profile !== ref.profile ||
    expected.version !== ref.version ||
    expected.id !== ref.id ||
    expected.publisher !== ref.publisher
  )
    throw new Error('organization_reference_invalid');
  return { root, manifest, ref, files };
}

async function loadReference(base: string, expected: Reference): Promise<OrganizationBundle> {
  const { root, manifest, ref, files } = await loadManifest(base, expected);
  await verifyPackageTree(root, files);
  const catalog = await readPrivateBytesFile(join(root, 'catalog.json'), maxManifest);
  if (
    !catalog ||
    sha(catalog.bytes) !== manifest.files.find((file) => file.path === 'catalog.json')?.sha256
  )
    throw new Error('organization_catalog_missing');
  return { root, manifest, reference: ref, ...checkedCatalog(manifest, catalog.bytes) };
}

// The manager can inspect an installed package even while the personal profile is running.
// Never import a plugin, expose credentials, or return private installation paths here.
export async function organizationStatus(base: string) {
  const state = await organizationState(base);
  delete state.retained;
  if (!state.active) return state;
  let bundle: OrganizationBundle;
  try {
    bundle = await loadReference(base, state.active);
  } catch {
    // Keep the recovery controls available if the installed package cannot be verified.
    return state;
  }
  const plugins = organizationEntries(bundle.catalog).map(({ manifest }) => {
    const { id, kind, name, localization } = manifest;
    const translations = Object.entries(localization?.translations ?? {}).flatMap(
      ([locale, { name }]) => (name?.trim() ? [[locale, { name }] as const] : []),
    );
    return {
      id,
      kind,
      name: name?.trim() || id,
      ...(localization && translations.length
        ? {
            localization: {
              defaultLocale: localization.defaultLocale,
              translations: Object.fromEntries(translations),
            },
          }
        : {}),
    };
  });
  const { name, permissions } = bundle.manifest;
  return {
    ...state,
    details: { name, permissions, plugins, online: Boolean(state.active.source) },
  };
}

export async function checkOrganizationUpdate(base: string) {
  const { active } = await organizationState(base);
  if (!active) throw new Error('organization_not_installed');
  if (!active.source) throw new Error('organization_update_not_configured');
  await loadReference(base, active);
  const { version } = await latestOrganizationRelease(active.source);
  return {
    revision: active.revision,
    version,
    available: isOrganizationUpgrade(active.version, version),
  };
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
  return inspectArchive(base, input.bytes);
}

async function inspectArchive(
  base: string,
  input: Uint8Array,
  source?: OrganizationSource,
  profileSource?: OrganizationSource,
) {
  let bytes = 0;
  const names = new Set<string>();
  const data = unzipSync(input, {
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
  const trust = source ?? sig;
  if (!raw || !trust || (source && sig) || !catalog || catalog.length > maxManifest)
    throw new Error('invalid_organization_archive');
  const { manifest, ref, files } = await authenticate(base, raw, trust, profileSource);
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

const preview = z.strictObject({
  generation: z.string(),
  ref: reference,
  changeSource: z.literal(true).optional(),
});

// Workspace sharing is part of the initial approval, not a permission an update may add or remove.
// Compare the pinned manifests, so recovery is still possible if a different file was damaged.
async function requireSameWorkspace(
  base: string,
  active: Reference,
  candidate: Reference,
  manifest?: OrganizationBundle['manifest'],
) {
  if (
    active.profile !== candidate.profile ||
    active.publisher !== candidate.publisher ||
    active.id !== candidate.id
  )
    throw new Error('organization_publisher_changed');
  if (!active.source && !candidate.source) return;
  const previous = (await loadManifest(base, active)).manifest;
  const next = manifest ?? (await loadManifest(base, candidate)).manifest;
  // Each manifest has already been checked against its own exact registry and package name.
  if (!isDeepStrictEqual(active.source, candidate.source)) {
    if (
      !active.source ||
      !candidate.source ||
      previous.desktop.providerId !== next.desktop.providerId ||
      previous.desktop.channelId !== next.desktop.channelId ||
      previous.desktop.workbenchPluginId !== next.desktop.workbenchPluginId ||
      previous.desktopWorkspace?.application !== next.desktopWorkspace?.application ||
      previous.desktopWorkspace?.workspace !== next.desktopWorkspace?.workspace
    )
      throw new Error('organization_workspace_changed');
  } else if (!isDeepStrictEqual(previous.desktopWorkspace, next.desktopWorkspace))
    throw new Error('organization_workspace_changed');
}

function checkSource(active: Reference, source: OrganizationSource, changeSource: boolean) {
  const same = isDeepStrictEqual(active.source, source);
  if (!active.source || (changeSource ? same : !same))
    throw new Error('organization_publisher_changed');
}

function checkVersion(installed: string, candidate: string, changeSource: boolean) {
  if (changeSource && installed === candidate) return;
  if (!isOrganizationUpgrade(installed, candidate))
    throw new Error('organization_upgrade_required');
}

function requireUpgrade(active: Reference, candidate: Reference, changeSource = false) {
  if (candidate.id !== active.id || candidate.publisher !== active.publisher)
    throw new Error('organization_publisher_changed');
  if (candidate.source) checkSource(active, candidate.source, changeSource);
  checkVersion(active.version, candidate.version, changeSource);
}

/** Download into a verified cache. No code or install scripts run before confirmation. */
export async function previewNpmOrganization(
  base: string,
  supplied?: OrganizationSource,
  mode: 'installNpm' | 'changeSource' = 'installNpm',
) {
  const { active, generation, retained } = await organizationState(base);
  const source = organizationSource.parse(supplied ?? active?.source);
  const changeSource = mode === 'changeSource';
  if (changeSource && !active?.source) throw new Error('organization_not_installed');
  if (active) checkSource(active, source, changeSource);
  const release = await latestOrganizationRelease(source);
  if (active) checkVersion(active.version, release.version, changeSource);
  const payload = await downloadOrganizationArchive(source, release);
  const saved = retained?.find((entry) => isDeepStrictEqual(entry.source, source));
  if (active && saved && saved.profile !== active.profile)
    throw new Error('organization_workspace_changed');
  const { ref, files, data, ids, manifest } = await inspectArchive(
    base,
    payload,
    source,
    active?.profileSource ?? active?.source ?? saved?.profileSource,
  );
  if (ref.version !== release.version) throw new Error('organization_package_changed');
  if (active) {
    requireUpgrade(active, ref, changeSource);
    await requireSameWorkspace(base, active, ref, manifest);
  } else if (saved) {
    await requireSameWorkspace(base, saved, ref, manifest);
  }
  await updatePrivateTextFile(previewFile(base), async () => {
    if ((await organizationState(base)).generation !== generation)
      throw new Error('organization_state_changed');
    if (active?.revision === ref.revision) await verifyPackageTree(bundleRoot(base, ref), files);
    else await publishPackageTree(bundleRoot(base, ref), files, data);
    return JSON.stringify({ generation, ref, ...(changeSource ? { changeSource: true } : {}) });
  });
  return {
    ...ref,
    ...(changeSource ? { previousSource: active?.source } : {}),
    name: manifest.name,
    ...(manifest.desktopWorkspace
      ? { workspaceApplication: manifest.desktopWorkspace.application }
      : {}),
    permissions: manifest.permissions,
    plugins: [...ids],
    generation,
  };
}

export type OrganizationAction =
  | 'install'
  | 'installNpm'
  | 'changeSource'
  | 'rollback'
  | 'personal'
  | 'enable'
  | 'uninstall';
export async function changeOrganization(
  base: string,
  action: OrganizationAction,
  generation: string,
  install?:
    | { archive: string; revision: string }
    | { source: OrganizationSource; revision: string },
  validate?: (bundle: OrganizationBundle) => Promise<void>,
) {
  const candidate =
    action === 'install' && install && 'archive' in install
      ? await inspectOrganization(base, install.archive)
      : undefined;
  await updatePrivateTextFile(stateFile(base), async (text) => {
    const state = parseState(text);
    if (generation !== state.generation) throw new Error('organization_state_changed');
    const next: State = { ...state, generation: randomUUID() };
    if (action === 'uninstall') {
      if (state.active?.profileSource) next.retained = [...(state.retained ?? []), state.active];
      delete next.active;
      delete next.previous;
      next.personal = true;
      next.pending = false;
    } else if (action === 'personal') {
      next.personal = true;
      next.pending = false;
    } else {
      let selected = state.active;
      if (action === 'installNpm' || action === 'changeSource') {
        const receipt = await readLocalConfigText(previewFile(base), { optional: true });
        if (!receipt || !install || !('source' in install))
          throw new Error('organization_confirmation_changed');
        const { ref, generation: reviewed, changeSource } = preview.parse(JSON.parse(receipt));
        const source = organizationSource.parse(install.source);
        if (
          !ref.source ||
          Boolean(changeSource) !== (action === 'changeSource') ||
          (changeSource && !state.active?.source) ||
          reviewed !== generation ||
          install.revision !== ref.revision ||
          source.registry !== ref.source.registry ||
          source.packageName !== ref.source.packageName
        )
          throw new Error('organization_confirmation_changed');
        if (state.active) requireUpgrade(state.active, ref, changeSource);
        else if (ref.profileSource) {
          const saved = state.retained?.find((entry) => isDeepStrictEqual(entry.source, source));
          if (!saved) throw new Error('organization_confirmation_changed');
          await requireSameWorkspace(base, saved, ref);
        }
        if (next.retained) {
          next.retained = next.retained.filter((entry) => entry.profile !== ref.profile);
          if (!next.retained.length) delete next.retained;
        }
        next.previous = state.active;
        selected = ref;
      } else if (action === 'install') {
        if (!candidate || candidate.ref.revision !== install?.revision)
          throw new Error('organization_confirmation_changed');
        selected = candidate.ref;
        if (state.active?.revision !== selected.revision) {
          if (state.active) requireUpgrade(state.active, selected);
          await publishPackageTree(bundleRoot(base, selected), candidate.files, candidate.data);
          next.previous = state.active;
        }
      } else if (action === 'rollback') {
        selected = state.previous;
        next.previous = state.active;
      } else if (action !== 'enable') throw new Error('organization_action_invalid');
      if (!selected) throw new Error('organization_not_installed');
      const bundle = await loadReference(base, selected);
      if (
        state.active &&
        (action === 'installNpm' || action === 'changeSource' || action === 'rollback')
      )
        await requireSameWorkspace(base, state.active, selected, bundle.manifest);
      await validate?.(bundle);
      next.active = selected;
      // Managing an installed npm pack from the personal workspace must not opt into it.
      next.personal = state.personal && !!state.active?.source && action !== 'enable';
      next.pending = !next.personal;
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
  await updatePrivateTextFile(stateFile(base), async (text) => {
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
        try {
          await requireSameWorkspace(base, state.active, state.previous);
          state.active = state.previous;
        } catch {
          // Never enter another workspace automatically if either declaration cannot be verified.
          state.personal = true;
        }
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
  return createArchive(metadata, files, executables, key);
}

export function createNpmOrganizationArchive(
  metadata: unknown,
  files: Record<string, Uint8Array>,
  executables: readonly string[],
) {
  return createArchive(metadata, files, executables);
}

function createArchive(
  metadata: unknown,
  files: Record<string, Uint8Array>,
  executables: readonly string[],
  key?: KeyObject,
) {
  const manifest = manifestSchema.omit({ files: true }).parse(metadata);
  if (manifest.format !== (key ? 1 : 2)) throw new Error('organization_format_invalid');
  const records = Object.keys(files)
    .sort()
    .map((path) => ({
      path,
      sha256: sha(files[path]!),
      ...(executables.includes(path) ? { executable: true } : {}),
    }));
  const value = manifestSchema.parse({ ...manifest, files: records });
  validateWorkspace(value);
  checkPackagePaths([
    ...records,
    { path: 'manifest.json', sha256: '' },
    { path: 'manifest.sig', sha256: '' },
  ]);
  checkedCatalog(value, files['catalog.json']!);
  const bytes = Buffer.from(JSON.stringify(value));
  return zipSync(
    {
      ...files,
      'manifest.json': bytes,
      ...(key ? { 'manifest.sig': sign(null, bytes, key) } : {}),
    },
    { level: 6, mtime: new Date(2000, 0, 1) },
  );
}
