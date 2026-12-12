import semver from 'semver';
import {
  ApplicationError,
  PluginInstallError,
  PluginPermissionError,
  pluginPackageSpec,
  pluginPermissionsSchema,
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

type Lookup = NonNullable<NonNullable<PluginHostDependencies['packages']>['latestVersion']>;

// One pool per host. The registry only needs the npm name, never an assistant's grants or data.
function createVersionLookup(available: () => void) {
  const pending = new Map<string, ReturnType<Lookup>>();
  const waiting: Array<() => void> = [];
  let active = 0;
  async function read(name: string, latest: Lookup) {
    if (active >= 4) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      available();
      return await latest(name);
    } finally {
      pending.delete(name);
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }
  return (name: string, latest: Lookup) => {
    let result = pending.get(name);
    if (!result) {
      // Register even a synchronous failure before the slot is released.
      result = Promise.resolve().then(() => read(name, latest));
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
    mutate,
  }: Pick<InstanceLifecycle, 'available' | 'initialize' | 'entriesFor' | 'mutate'>,
  deps: Pick<PluginHostDependencies, 'packages' | 'onError'>,
  deployPackage: (
    context: RequestContext,
    packages: NonNullable<PluginHostDependencies['packages']>,
    name: string,
    version: string,
    previous: Instance,
    allow?: readonly string[],
  ) => Promise<ExtensionSource>,
): PluginHost['update'] {
  const lookup = createVersionLookup(available);
  return async function update(context, { name, checkOnly, allow, version, installationId }) {
    if (installationId !== undefined && (!name || checkOnly))
      throw new ApplicationError('invalid_request', 'Expected a named update');
    if (
      allow !== undefined &&
      (!name || checkOnly || !pluginPermissionsSchema.safeParse(allow).success)
    )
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
    const inspect = async (
      entry: Instance,
      source: ExtensionSource,
    ): Promise<PluginUpdateResult> => {
      const result: PluginUpdateResult = {
        name: source.name,
        pluginId: source.manifest.id,
        currentVersion: source.version,
        status: 'current',
      };

      available();
      try {
        const release =
          version ??
          (await (checkOnly ? lookup(source.name, latestVersion) : latestVersion(source.name)));
        available();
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
        await deployPackage(context, packages, source.name, latest, entry, allow);
        result.status = 'updated';
      } catch (error) {
        result.status = 'failed';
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
    const targets = () => {
      const selected = [];
      for (const entry of entriesFor(context).values()) {
        const source = entry.settings.source;
        if (!source || (name !== undefined && source.name !== name)) continue;
        checkInstallation(entry, installationId);
        selected.push({ entry, source });
      }
      if (name && !selected.length) {
        checkInstallation(undefined, installationId);
        throw new ApplicationError('not_found', 'This npm package is not installed for this Agent');
      }
      return selected;
    };
    if (checkOnly) {
      // Reads use an immutable selection. Never hold the assistant's write queue on npm.
      await initialize(context);
      const selected = targets();
      const results = await Promise.all(
        selected.map(({ entry, source }) => inspect(entry, source)),
      );
      available();
      const current = entriesFor(context);
      return results.filter((result, i) => current.get(result.pluginId) === selected[i]!.entry);
    }
    return mutate(context, async () => {
      const results: PluginUpdateResult[] = [];
      for (const { entry, source } of targets()) results.push(await inspect(entry, source));
      return results;
    });
  };
}
