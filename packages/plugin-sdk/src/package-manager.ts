import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  ApplicationError,
  PluginInstallError,
  PluginPermissionError,
  pluginGrantsSchema,
  pluginPackageSpec,
  pluginUninstallOptions,
  type PluginUninstallResult,
  type PluginInstallation,
  type JsonValue,
  type RequestContext,
} from '@hi-harness/contracts';
import { readPackageAsset, removeDirectory } from '@hi-harness/fs';
import { prepareExtension, type ExtensionSource } from './loader.js';
import type { PluginHost } from './api.js';
import type { PluginHostDependencies } from './ports.js';
import { nextPackageState, packagePermissions, recordEvent } from './package-management.js';
import { checkInstallation, type Instance, type InstanceLifecycle } from './plugin-instance.js';
import { PluginRuntimeCompatibilityError } from './runtime-compatibility.js';
import { createPackageUpdates } from './package-updates.js';

export const registry = 'plugin_registry_v1';
export const retainedKey = (source: ExtensionSource) =>
  createHash('sha256')
    .update(JSON.stringify(['retained', source.name, source.manifest.kind, source.manifest.id]))
    .digest('hex');
export function packageDataId(id: string, value: string | undefined) {
  if (value === undefined || value === id) return id;
  if (!/^npm:[a-f0-9-]{36}$/.test(value)) throw new Error('Invalid plugin data identity');
  return value;
}
const retainedData = z.strictObject({
  dataId: z.string(),
  schemaVersion: z.number().int().nonnegative(),
});

export function createPackageManager(
  lifecycle: InstanceLifecycle,
  deps: Pick<
    PluginHostDependencies,
    | 'packages'
    | 'storage'
    | 'purgeChannel'
    | 'secrets'
    | 'purgeSecrets'
    | 'onError'
    | 'validateActivation'
  >,
): Pick<PluginHost, 'install' | 'previewPackage' | 'rollback' | 'update' | 'uninstall'> {
  const { mutate, entriesFor, available, reserved, activate, dispose, newInstance, save } =
    lifecycle;
  async function removeSettings(
    context: RequestContext,
    entry: Instance,
    source: ExtensionSource,
    purge: boolean,
  ) {
    const id = source.manifest.id;
    const dataId = entry.settings.dataId ?? id;
    if (purge) {
      // Recovery after partial cleanup must never auto-start the plugin.
      if (entry.settings.enabled) await save(entry, { ...entry.settings, enabled: false });
      if (source.manifest.kind === 'channel') {
        if (!deps.purgeChannel)
          throw new ApplicationError('unavailable', 'Channel cleanup unavailable');
        await deps.purgeChannel(context, dataId);
      }
      if (deps.secrets && !deps.purgeSecrets)
        throw new ApplicationError('unavailable', 'Credential cleanup unavailable');
      await deps.purgeSecrets?.(context, dataId);
    }
    await deps.storage.transaction(context, async (tx) => {
      const previous = await tx.get<Record<string, JsonValue>>(registry, 'settings');
      if (!previous || !Object.hasOwn(previous.value, id))
        throw new ApplicationError('conflict', 'Plugin settings changed');
      const values = { ...previous.value };
      const retained = retainedKey(source);
      if (purge) {
        const collection = 'plugin:' + dataId;
        // Read each page once before buffering deletes. Otherwise each list must
        // reconcile the growing set of pending writes with the underlying rows.
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await tx.list(collection, { limit: 100, ...(cursor && { cursor }) });
          for (const row of page.items) ids.push(row.id);
          cursor = page.nextCursor;
        } while (cursor);
        for (const key of ids) await tx.delete(collection, key);
        await tx.delete(registry, retained);
      } else {
        await tx.put(registry, {
          id: retained,
          expectedRevision: null,
          value: { dataId, schemaVersion: entry.settings.schemaVersion ?? 0 },
        });
      }
      delete values[id];
      await tx.put(registry, {
        id: 'settings',
        expectedRevision: previous.revision,
        value: values,
      });
    });
  }
  async function downloadPackage(
    packages: NonNullable<PluginHostDependencies['packages']>,
    spec: string,
    target: string,
  ) {
    try {
      await packages.install(spec, target);
    } catch (error) {
      if (error instanceof ApplicationError) throw error;
      throw new PluginInstallError('unavailable', 'Could not install npm package', {
        error: 'download_failed',
      });
    }
  }
  async function deployPackage(
    context: RequestContext,
    packages: NonNullable<PluginHostDependencies['packages']>,
    name: string,
    version?: string,
    previous?: Instance,
    allow: readonly string[] = [],
    command: { action: 'install' | 'rollback' } | { action: 'update'; assertCurrent(): void } = {
      action: 'install',
    },
  ) {
    const directory = randomUUID();
    const target = resolve(packages.root, directory);
    try {
      await downloadPackage(packages, version ? name + '@' + version : name, target);
      available();
      if (command.action === 'update') command.assertCurrent();
      const prepared = await prepareExtension(
        packages.root,
        directory,
        name,
        version,
        [
          ...(previous?.settings.source?.permissions ?? []).filter(
            (p) => !previous?.settings.revoked?.includes(p),
          ),
          ...allow,
        ],
        previous?.settings.source,
      ).catch((error) => {
        if (error instanceof PluginRuntimeCompatibilityError) throw error;
        if (error instanceof PluginPermissionError) {
          // Each retry is a new request. A partial confirmation must not lose earlier grants.
          throw new PluginPermissionError(
            [...new Set([...allow, ...error.permissions])],
            error.version,
          );
        }
        throw new ApplicationError(
          'invalid_request',
          'Invalid or unsupported hi harness plugin package',
        );
      });
      // Install and rollback already run in the mutation queue. Updates enter it only after
      // staging, and must still target the snapshot from before either network request.
      const commit = () => {
        available();
        if (command.action === 'update') command.assertCurrent();
        return commitPackage(context, packages.root, prepared, previous, allow, command.action);
      };
      if (command.action === 'update') await mutate(context, commit);
      else await commit();
      return prepared.source;
    } catch (error) {
      await removeDirectory(target).catch((cleanup) => deps.onError?.(cleanup, name));
      if (previous && !(error instanceof PluginPermissionError)) {
        recordEvent(
          previous.metrics,
          'error',
          error instanceof PluginInstallError
            ? error.failure.error
            : error instanceof ApplicationError && error.code === 'unknown_outcome'
              ? 'restore_failed'
              : error instanceof ApplicationError && error.code === 'conflict'
                ? 'conflict'
                : 'invalid_package',
        );
      }
      if (error instanceof ApplicationError) throw error;
      throw new ApplicationError('unavailable', 'Could not install npm package');
    }
  }

  async function commitPackage(
    context: RequestContext,
    root: string,
    prepared: Awaited<ReturnType<typeof prepareExtension>>,
    previous: Instance | undefined,
    allow: readonly string[],
    action: 'install' | 'update' | 'rollback',
  ) {
    const { source } = prepared;
    const entries = entriesFor(context);
    const id = source.manifest.id;
    if (reserved(id) || entries.get(id) !== previous)
      throw new ApplicationError('conflict', 'Unexpected or already registered plugin ID');
    // Validate before disabling or replacing a working installation, even for a disabled upgrade.
    deps.validateActivation?.(prepared.registration.definition.manifest);
    const oldSource = previous?.settings.source;
    if (previous?.settings.revoked?.length) {
      const required = packagePermissions(source);
      const missing = previous.settings.revoked.filter(
        (p) => required.includes(p) && !allow.includes(p),
      );
      if (missing.length)
        throw new PluginPermissionError([...new Set([...allow, ...missing])], source.version);
    }
    if (oldSource && source.manifest.kind !== oldSource.manifest.kind)
      throw new ApplicationError('conflict', 'Plugin family cannot change');
    const retained = previous
      ? undefined
      : await deps.storage.transaction(context, async (tx) => {
          const record = await tx.get(registry, retainedKey(source));
          return record ? retainedData.parse(record.value) : undefined;
        });
    const dataId =
      previous || retained
        ? packageDataId(id, previous?.settings.dataId ?? retained?.dataId)
        : 'npm:' + randomUUID();
    const schemaVersion = previous
      ? (previous.settings.schemaVersion ?? 0)
      : (retained?.schemaVersion ?? source.schemaVersion ?? 0);
    if ((source.schemaVersion ?? 0) < schemaVersion)
      throw new ApplicationError('conflict', 'Cannot downgrade plugin data');
    const next = newInstance(context, prepared.registration, {
      dataId,
      schemaVersion,
      version: source.manifest.version,
      enabled: action === 'install' || previous?.settings.enabled === true,
      config: previous?.settings.config ?? {},
      ...nextPackageState(source, previous?.settings),
      metadata: prepared.metadata,
    });
    if (previous) next.metrics.diagnostics = [...previous.metrics.diagnostics];
    let suspended = false;
    if (
      previous?.state === 'enabled' &&
      (oldSource?.exclusive ||
        source.exclusive ||
        source.manifest.kind === 'channel' ||
        schemaVersion !== (source.schemaVersion ?? 0))
    ) {
      previous.state = 'disabling';
      try {
        await dispose(previous);
      } catch (error) {
        previous.state = 'error';
        previous.error = 'Plugin cleanup failed. Check the resource before enabling again.';
        deps.onError?.(error, id);
        throw new ApplicationError('unknown_outcome', 'Could not safely stop the previous plugin');
      }
      suspended = true;
    }
    try {
      if (next.settings.enabled)
        await activate(next, true).catch(() => {
          throw new PluginInstallError('unavailable', 'Extension activation failed', {
            error: 'activation_failed',
          });
        });
      else await save(next, next.settings, true);
    } catch (error) {
      if (suspended && previous) {
        try {
          await activate(previous, false);
        } catch {
          throw new ApplicationError(
            'unknown_outcome',
            'Could not restore the previous plugin activation',
          );
        }
      }
      throw error;
    }
    if (previous) recordEvent(next.metrics, action === 'rollback' ? 'rollback' : 'update');
    entries.set(id, next);
    if (previous?.settings.source) {
      previous.state = 'disabling';
      if (!suspended)
        await dispose(previous).catch((error) => deps.onError?.(error, source.manifest.id));
      await removeDirectory(resolve(root, previous.settings.source.directory)).catch((error) =>
        deps.onError?.(error, source.manifest.id),
      );
    }
  }

  return {
    async previewPackage(context, spec, installationId) {
      const request = pluginPackageSpec(spec);
      if (!request)
        throw new ApplicationError(
          'invalid_request',
          'Expected an npm package name and optional exact version',
        );
      const packages = deps.packages;
      if (!packages)
        throw new ApplicationError('not_implemented', 'Package management unavailable');
      await lifecycle.initialize(context);
      // Share the assistant's staging queue without locking live instances during download.
      return lifecycle.stageUpdate(context, async () => {
        const current = () =>
          [...entriesFor(context).values()].find(
            (item) => item.settings.source?.name === request.name,
          );
        available();
        const selected = current();
        checkInstallation(selected, installationId);
        // Match install: a bare name reuses an existing version.
        const version = request.version ?? selected?.settings.source?.version;
        const target = resolve(packages.root, randomUUID());
        try {
          await downloadPackage(
            packages,
            version ? request.name + '@' + version : request.name,
            target,
          );
          const root = resolve(target, 'node_modules', request.name);
          const { validatePluginFiles } = await import('./validate.js');
          const result = await validatePluginFiles((path) => readPackageAsset(root, path), {
            directory: false,
            preview: true,
          }).catch((error) => {
            if (error instanceof PluginRuntimeCompatibilityError) throw error;
            throw new PluginInstallError('invalid_request', 'Could not validate plugin package', {
              error: 'invalid_package',
            });
          });
          if (result.name !== request.name || (version && version !== result.version))
            throw new PluginInstallError('invalid_request', 'Unexpected plugin release', {
              error: 'invalid_package',
            });
          available();
          const entry = current();
          checkInstallation(entry, installationId);
          const old = entry?.settings.source;
          return {
            state: 'preview' as const,
            name: result.name,
            version: result.version,
            kind: result.kind,
            permissions: result.permissions,
            checkedFiles: result.checkedFiles,
            runtimeChecks: result.warnings.length > 0,
            ...(result.pluginId && { pluginId: result.pluginId }),
            ...(result.author && { author: result.author }),
            ...(result.runtimeApi && { runtimeApi: result.runtimeApi }),
            ...(old && {
              installed: {
                version: old.version,
                permissions: packagePermissions(old),
                revoked: entry?.settings.revoked ?? [],
              },
            }),
          };
        } finally {
          await removeDirectory(target);
        }
      });
    },
    update: createPackageUpdates(lifecycle, deps, deployPackage),
    async rollback(context, name, version, allow, installationId) {
      const packages = deps.packages;
      if (!packages)
        throw new ApplicationError('not_implemented', 'Package management unavailable');
      if (
        pluginPackageSpec(name + '@' + version)?.version !== version ||
        (allow !== undefined && !pluginGrantsSchema.safeParse(allow).success)
      )
        throw new ApplicationError('invalid_request', 'Invalid package version or permissions');
      return mutate<import('@hi-harness/contracts').PluginVersionSwitch>(context, async () => {
        const entry = [...entriesFor(context).values()].find(
          (item) => item.settings.source?.name === name,
        );
        checkInstallation(entry, installationId);
        if (!entry?.settings.history?.includes(version))
          throw new ApplicationError(
            'conflict',
            'Version is not in this assistant’s installation history',
          );
        const enabled = entry.settings.enabled;
        const source = await deployPackage(context, packages, name, version, entry, allow, {
          action: 'rollback',
        });
        return {
          name,
          version,
          pluginId: source.manifest.id,
          state: enabled ? 'enabled' : 'disabled',
        };
      });
    },
    async install(context, spec, allow, installationId) {
      if (allow !== undefined && !pluginGrantsSchema.safeParse(allow).success)
        throw new ApplicationError('invalid_request', 'Invalid plugin grants');
      const packages = deps.packages;
      if (!packages)
        throw new ApplicationError('not_implemented', 'Package installation is unavailable');
      const request = pluginPackageSpec(spec);
      if (!request)
        throw new ApplicationError(
          'invalid_request',
          'Use an npm package name with an optional exact version',
        );
      return mutate<PluginInstallation>(context, async () => {
        const entries = entriesFor(context);
        for (const entry of entries.values()) {
          const source = entry.settings.source;
          if (source?.name !== request.name) continue;
          checkInstallation(entry, installationId);
          if (request.version && request.version !== source.version) {
            const installed = await deployPackage(
              context,
              packages,
              request.name,
              request.version,
              entry,
              allow,
            );
            return {
              name: installed.name,
              version: installed.version,
              pluginId: installed.manifest.id,
              state: 'enabled',
            };
          }
          if (entry.state !== 'enabled')
            await activate(entry, true, false, allow).catch((error) => {
              if (
                error instanceof PluginPermissionError ||
                (error instanceof ApplicationError && error.code === 'plugin_upgrade_required')
              )
                throw error;
              throw new PluginInstallError('unavailable', 'Extension activation failed', {
                error: 'activation_failed',
              });
            });
          return {
            name: source.name,
            version: source.version,
            pluginId: source.manifest.id,
            state: 'enabled',
          };
        }
        checkInstallation(undefined, installationId);
        const source = await deployPackage(
          context,
          packages,
          request.name,
          request.version,
          undefined,
          allow,
        );
        return {
          name: source.name,
          version: source.version,
          pluginId: source.manifest.id,
          state: 'enabled',
        };
      });
    },
    async uninstall(context, target, options = {}) {
      const trimmed = target.trim();
      if (!pluginUninstallOptions([trimmed, ...(options.by ? ['--' + options.by] : [])]))
        throw new ApplicationError(
          'invalid_request',
          'Expected an installed npm package or plugin ID',
        );
      const packages = deps.packages;
      if (!packages)
        throw new ApplicationError('not_implemented', 'Package management is unavailable');
      return mutate<PluginUninstallResult>(context, async () => {
        const entries = entriesFor(context);
        const matches = [...entries.values()].filter(
          (item) =>
            (options.by !== 'id' && item.settings.source?.name === trimmed) ||
            (options.by !== 'package' && item.registration.definition.manifest.id === trimmed),
        );
        if (matches.length > 1)
          throw new ApplicationError('conflict', 'Ambiguous plugin target. Use --id or --package.');
        const entry = matches[0];
        checkInstallation(entry, options.installationId);
        if (!entry) {
          if (reserved(trimmed))
            throw new ApplicationError(
              'forbidden',
              'Built-in system plugins cannot be uninstalled',
            );
          throw new ApplicationError('not_found', 'This plugin is not installed for this Agent');
        }
        const source = entry.settings.source;
        if (!source)
          throw new ApplicationError('forbidden', 'Built-in system plugins cannot be uninstalled');
        const id = entry.registration.definition.manifest.id;
        if (entry.state === 'enabled') {
          entry.state = 'disabling';
          try {
            await dispose(entry);
          } catch (error) {
            entry.state = 'error';
            entry.error = 'Plugin cleanup failed. Check the resource before uninstalling again.';
            deps.onError?.(error, id);
            throw new ApplicationError('unknown_outcome', 'Could not safely stop the plugin');
          }
        }
        try {
          await removeSettings(context, entry, source, options.purge === true);
        } catch (error) {
          entry.state = 'error';
          entry.error = 'Plugin removal incomplete. Retry uninstall.';
          deps.onError?.(error, id);
          throw new ApplicationError(
            'unknown_outcome',
            'Plugin removal incomplete. Retry uninstall.',
          );
        }
        entries.delete(id);
        await removeDirectory(resolve(packages.root, source.directory)).catch((error) =>
          deps.onError?.(error, id),
        );
        return {
          name: source.name,
          pluginId: id,
          version: source.version,
          status: 'uninstalled',
          data: options.purge ? 'purged' : 'retained',
        };
      });
    },
  };
}
