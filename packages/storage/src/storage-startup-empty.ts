import { isDeepStrictEqual } from 'node:util';
import type { StorageBackend, StorageFormatRegistration, StorageOpenContext } from './backend.js';
import type {
  StorageInstanceConfiguration,
  StorageLayout,
  StoragePublicationQueue,
} from './layout.js';
import type { StorageMigrationIdentity } from './migration.js';
import { isStorageOperationName } from './storage-control-state.js';
import type { StorageService } from './api.js';

export interface EmptyStorageStartup {
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly sourceId: string;
  readonly target: StorageInstanceConfiguration;
}

export function readEmptyStorageStartup(
  value: unknown,
  readTarget: (value: unknown) => StorageInstanceConfiguration,
): EmptyStorageStartup {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid empty startup storage');
  const { operationId, expectedRevision, sourceId, target: raw } = value as Record<string, unknown>;
  if (
    !isStorageOperationName(operationId) ||
    !isStorageOperationName(sourceId) ||
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1
  )
    throw new Error('Invalid empty startup storage reservation');
  const target = readTarget(raw);
  if (target.type !== 'standard' || target.id === sourceId)
    throw new Error('Invalid empty startup storage destination');
  return { operationId, expectedRevision, sourceId, target };
}

function publishEmptyStartup(
  current: StorageLayout,
  identity: StorageMigrationIdentity,
): StorageLayout {
  const {
    emptyStartup: reserved,
    replication: _replication,
    legacyUpgrade: _legacyUpgrade,
    synchronousStorageIdentities: _identities,
    ...layout
  } = current;
  if (!reserved || current.primaryStorageId !== reserved.sourceId)
    throw new Error('storage_empty_startup_reservation_conflict');
  const { target, sourceId, operationId } = reserved;
  return {
    ...layout,
    configRevision: layout.configRevision + 1,
    primaryStorageId: target.id,
    activeStorages: [...layout.activeStorages, target],
    managedInstances: {
      ...layout.managedInstances,
      [target.id]: { operationId, ready: true, identity },
    },
    synchronousStorageIds: [target.id],
    ...(layout.scheduledRetirements && {
      scheduledRetirements: layout.scheduledRetirements.filter(
        ({ targetId }) => targetId !== sourceId,
      ),
    }),
  };
}

export function completesEmptyStorageStartup(current: StorageLayout, next: StorageLayout): boolean {
  const reserved = current.emptyStartup;
  if (!reserved || next.emptyStartup) return false;
  const target = next.managedInstances?.[reserved.target.id];
  return (
    !!target?.identity?.fileKey &&
    isDeepStrictEqual(publishEmptyStartup(current, target.identity), next)
  );
}

export async function provisionEmptyStartupStorage<Service extends StorageService>(
  registration: StorageFormatRegistration<Service>,
  context: Omit<StorageOpenContext, 'mode' | 'instanceId'>,
  target: StorageInstanceConfiguration,
  operationId: string,
): Promise<{ backend: StorageBackend<Service>; identity: StorageMigrationIdentity }> {
  if (!registration.provisionManaged) throw new Error('storage_managed_format_unavailable');
  const config = registration.managedConfigSchema?.parse(target.config) ?? target.config;
  const backend = await registration.provisionManaged(config, {
    ...context,
    mode: 'provision-managed',
    instanceId: target.id,
    managedOperationId: operationId,
  });
  try {
    const identity = await backend.migration?.identify();
    const result = await backend.check?.();
    if (!identity?.fileKey || !result) throw new Error('storage_empty_startup_check_failed');
    return { backend, identity };
  } catch (error) {
    await backend.close();
    throw error;
  }
}

export async function publishReservedEmptyStartup(
  mutate: StoragePublicationQueue,
  reservedLayout: StorageLayout,
  identity: StorageMigrationIdentity,
  beforeReplace?: () => void,
): Promise<StorageLayout> {
  return mutate(async (latest) => {
    if (
      !latest ||
      latest.configRevision !== reservedLayout.configRevision ||
      !isDeepStrictEqual(latest.emptyStartup, reservedLayout.emptyStartup)
    )
      throw new Error('storage_config_revision_conflict');
    const next = publishEmptyStartup(latest, identity);
    return { value: next, next, ...(beforeReplace && { beforeReplace }) };
  });
}
