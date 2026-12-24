import type { PluginDetails, PluginDiagnosticsEvent, PluginView } from '@hi-harness/contracts';
import type { ExtensionSource } from './loader.js';
import type { PluginRegistration } from './api.js';

export type PackageState = {
  source?: ExtensionSource;
  history?: string[];
  revoked?: string[];
  previousPermissions?: string[];
  metadata?: Pick<PluginDetails, 'author' | 'runtimeApi'>;
};

export type PluginMetrics = {
  activationMs?: number;
  diagnostics: PluginDiagnosticsEvent[];
};

export function recordEvent(
  metrics: PluginMetrics,
  event: PluginDiagnosticsEvent['event'],
  code?: PluginDiagnosticsEvent['code'],
) {
  // Record only host-generated codes. Plugin exceptions and installer stderr may contain secrets.
  metrics.diagnostics.unshift({ at: new Date().toISOString(), event, ...(code && { code }) });
  metrics.diagnostics.length = Math.min(metrics.diagnostics.length, 20);
}

export function packagePermissions(source: ExtensionSource) {
  return [
    ...new Set([
      ...(source.permissions ?? []),
      ...(source.manifest.capabilities ?? []).filter((p) => p !== 'storage:intercept'),
    ]),
  ];
}

export function nextPackageState(source: ExtensionSource, previous?: PackageState): PackageState {
  const old = previous?.source;
  if (!old) return { source };
  const history = [...new Set([old.version, ...(previous.history ?? [])])]
    .filter((version) => version !== source.version)
    .slice(0, 10);
  return { source, history, previousPermissions: packagePermissions(old) };
}

export function packageView(
  registration: PluginRegistration,
  settings: PackageState,
  metrics: PluginMetrics,
): Pick<PluginView, 'grants' | 'storageCollections' | 'details'> {
  const revoked = settings.revoked ?? [];
  const permissions = settings.source
    ? packagePermissions(settings.source)
    : registration.grants.flatMap((grant) =>
        grant === 'storage:intercept'
          ? (registration.storageCollections ?? []).map((collection) => grant + ':' + collection)
          : [grant],
      );
  const previous = settings.previousPermissions ?? permissions;
  const collections = (registration.storageCollections ?? []).filter(
    (c) => !revoked.includes('storage:intercept:' + c),
  );
  return {
    grants: registration.grants.filter(
      (grant) =>
        !revoked.includes(grant) && (grant !== 'storage:intercept' || collections.length > 0),
    ),
    storageCollections: collections,
    details: {
      ...settings.metadata,
      history: settings.history ?? [],
      permissions,
      revoked,
      addedPermissions: permissions.filter((permission) => !previous.includes(permission)),
      removedPermissions: previous.filter((permission) => !permissions.includes(permission)),
      ...metrics,
    },
  };
}
