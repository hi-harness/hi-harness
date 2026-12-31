import semver from 'semver';
import {
  ApplicationError,
  PluginInstallError,
  PluginInstallationChangedError,
  PluginPermissionError,
  pluginPackageSpec,
  pluginGrantsSchema,
  type PluginUpdateResult,
  type RequestContext,
} from '@hi-harness/contracts';
import type { PluginHost } from './api.js';
import type { ExtensionSource } from './loader.js';
import { checkInstallation, type Instance, type InstanceLifecycle } from './plugin-instance.js';
import {
  checkPluginRuntimeApi,
  pluginRuntimeApiVersion,
  PluginRuntimeCompatibilityError,
} from './runtime-compatibility.js';
import { recordEvent } from './package-management.js';
import type { PluginHostDependencies } from './ports.js';

type UpdateTarget = { entry: Instance; source: ExtensionSource; assertCurrent(): void };
type Lookup = NonNullable<NonNullable<PluginHostDependencies['packages']>['latestVersion']>;

// One pool per host. The registry only needs the npm name, never an assistant's grants or data.
function createVersionLookup(available: () => void) {
  const pending = new Map<string, ReturnType<Lookup>>();
  const waiting: Array<() => void> = [];
  let active = 0;
  async function read(name: string, latest: Lookup, shared: boolean) {
    if (active >= 4) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      available();
      return await latest(name);
    } finally {
      if (shared) pending.delete(name);
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }
  return (name: string, latest: Lookup, checkOnly: boolean) => {
    // Manual updates use fresh metadata, even if a background check is still pending.
    if (!checkOnly) return read(name, latest, false);
    let result = pending.get(name);
    if (!result) {
      // Register even a synchronous failure before the slot is released.
      result = Promise.resolve().then(() => read(name, latest, true));
      pending.set(name, result);
    }
    return result;
  };
}

export function createPackageUpdates(
  {
    available,
    initialize,
    entriesFor,
    stageUpdate,
  }: Pick<InstanceLifecycle, 'available' | 'initialize' | 'entriesFor' | 'stageUpdate'>,
  deps: Pick<PluginHostDependencies, 'packages' | 'onError'>,
  deployPackage: (
    context: RequestContext,
    packages: NonNullable<PluginHostDependencies['packages']>,
    name: string,
    version: string,
    previous: Instance,
    allow: readonly string[] | undefined,
    update: { action: 'update'; assertCurrent(): void },
  ) => Promise<ExtensionSource>,
): PluginHost['update'] {
  const lookup = createVersionLookup(available);
  return async function update(context, { name, checkOnly, allow, version, installationId }) {
    if (installationId !== undefined && (!name || checkOnly))
      throw new ApplicationError('invalid_request', 'Expected a named update');
    if (allow !== undefined && (!name || checkOnly || !pluginGrantsSchema.safeParse(allow).success))
      throw new ApplicationError('invalid_request', 'Grant permissions only for a named update');
    const packages = deps.packages;
    const latestVersion = packages?.latestVersion?.bind(packages);
    if (!packages || !latestVersion)
      throw new ApplicationError('not_implemented', 'Package updates are unavailable');
    if (name !== undefined && pluginPackageSpec(name)?.name !== name)
      throw new ApplicationError('invalid_request', 'Expected an installed npm package name');
    if (
      version !== undefined &&
      (!allow || pluginPackageSpec(name + '@' + version)?.version !== version)
    )
      throw new ApplicationError(
        'invalid_request',
        'Expected an exact version for a named permission grant',
      );
    await initialize(context);
    available();
    const entries = entriesFor(context);
    const selected: UpdateTarget[] = [];
    for (const entry of entries.values()) {
      const { settings, state, installationId: expected } = entry;
      const source = settings.source;
      if (!source || (name !== undefined && source.name !== name)) continue;
      checkInstallation(entry, installationId);
      selected.push({
        entry,
        source,
        assertCurrent() {
          // A grant change rotates the ID. Configure and enable/disable replace settings.
          checkInstallation(entries.get(source.manifest.id), expected);
          // A failed stop can leave the same settings and ID but require manual recovery.
          if (entry.settings !== settings || entry.state !== state)
            throw new PluginInstallationChangedError();
        },
      });
    }
    if (name && !selected.length) {
      checkInstallation(undefined, installationId);
      throw new ApplicationError('not_found', 'This npm package is not installed for this Agent');
    }
    const inspect = async ({
      entry,
      source,
      assertCurrent,
    }: UpdateTarget): Promise<PluginUpdateResult> => {
      const result: PluginUpdateResult = {
        name: source.name,
        pluginId: source.manifest.id,
        currentVersion: source.version,
        status: 'current',
      };

      available();
      try {
        if (!checkOnly) assertCurrent();
        const release = version ?? (await lookup(source.name, latestVersion, Boolean(checkOnly)));
        available();
        if (!checkOnly) assertCurrent();
        const latest = typeof release === 'string' ? release : release.version;
        if (
          !semver.valid(latest) ||
          pluginPackageSpec(source.name + '@' + latest)?.version !== latest
        )
          throw new Error('Invalid npm latest version');
        const newer = semver.gt(latest, source.version);
        result.latestVersion = latest;
        if (!newer) return result;
        if (typeof release !== 'string') checkPluginRuntimeApi(release.runtimeApi);
        if (checkOnly) {
          result.status = 'available';
          return result;
        }
        await deployPackage(context, packages, source.name, latest, entry, allow, {
          action: 'update',
          assertCurrent,
        });
        result.status = 'updated';
      } catch (error) {
        result.status = 'failed';
        if (error instanceof PluginInstallationChangedError) {
          if (installationId !== undefined) throw error;
          result.error = 'update_failed';
          result.reason = 'conflict';
          return result;
        }
        if (error instanceof PluginRuntimeCompatibilityError) {
          result.error = 'incompatible_runtime';
          result.requiredRuntimeApi = error.required;
          result.runtimeApiVersion = pluginRuntimeApiVersion;
          return result;
        }
        if (error instanceof PluginPermissionError) {
          result.error = 'approval_required';
          result.requiredPermissions = error.permissions;
          return result;
        }
        result.error =
          error instanceof ApplicationError && error.code === 'unknown_outcome'
            ? 'restore_failed'
            : result.latestVersion
              ? 'update_failed'
              : 'check_failed';
        if (result.error === 'update_failed' && error instanceof ApplicationError) {
          if (error instanceof PluginInstallError) {
            const reason = error.failure.error;
            if (reason !== 'restore_failed' && reason !== 'incompatible_runtime')
              result.reason = reason;
          } else if (error.code === 'conflict') result.reason = 'conflict';
          else if (error.code === 'invalid_request') result.reason = 'invalid_package';
        }
        if (result.error === 'check_failed') recordEvent(entry.metrics, 'error', 'check_failed');
        deps.onError?.(error, source.manifest.id);
      }

      return result;
    };
    if (checkOnly) {
      const results = await Promise.all(selected.map(inspect));
      available();
      return results.filter((result, i) => entries.get(result.pluginId) === selected[i]!.entry);
    }
    return stageUpdate(context, async () => {
      const results: PluginUpdateResult[] = [];
      for (const target of selected) results.push(await inspect(target));
      return results;
    });
  };
}
