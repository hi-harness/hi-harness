import {
  defaultStorageRetirementSchedule,
  storageRetirementScheduleSchema,
  type StorageRetirementSchedule,
} from '@hh/contracts';
import {
  storageInstanceSerial,
  type StorageCleanupFile,
  type StorageConnectionConfig,
} from './backend.js';
import { readStorageCleanupFiles } from './cleanup.js';
import type {
  StorageInstanceConfiguration,
  StorageLayout,
  StorageLayoutStore,
  StorageRetirementMutation,
} from './layout.js';
import type { StorageMigrationIdentity } from './migration.js';
import { isStorageOperationName } from './storage-control-state.js';

export const storageLifecycleHourMs = 60 * 60 * 1000;
export const storageRetirementDelayMs =
  defaultStorageRetirementSchedule.delayHours * storageLifecycleHourMs;

export interface ScheduledStorageRetirement extends StorageRetirementRequest {
  readonly retireAt: number | null;
  readonly schedule?: StorageRetirementSchedule;
  readonly cleanupProof?: StorageCleanupProof;
}

export interface StorageRetirementRequest {
  readonly operationId: string;
  readonly targetId: string;
  readonly expectedRevision: number;
}

export interface StorageCleanupProof {
  readonly config: StorageConnectionConfig;
  readonly identity: StorageMigrationIdentity & { readonly fileKey: string };
  readonly files?: readonly StorageCleanupFile[];
  readonly provisionOperationId?: string;
  readonly formerPrimary?: true;
}

export interface RetiredStorageRecord extends Omit<StorageInstanceConfiguration, 'config'> {
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly retiredRevision: number;
  readonly cleanupNotBefore?: number;
  readonly scheduledFromRevision?: number;
  readonly schedule?: StorageRetirementSchedule;
  readonly cleanupProof?: StorageCleanupProof;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readCleanupProof(value: unknown): StorageCleanupProof {
  if (!isRecord(value) || !isRecord(value.config) || !isRecord(value.identity))
    throw new Error('Invalid retired storage cleanup proof');
  const { location, fileKey } = value.identity;
  const { formerPrimary, provisionOperationId } = value;
  if (
    typeof location !== 'string' ||
    !location ||
    location.length > 4096 ||
    typeof fileKey !== 'string' ||
    !fileKey ||
    fileKey.length > 4096 ||
    (formerPrimary !== undefined &&
      (formerPrimary !== true ||
        provisionOperationId !== undefined ||
        value.files === undefined)) ||
    (provisionOperationId !== undefined && !isStorageOperationName(provisionOperationId))
  )
    throw new Error('Invalid retired storage cleanup identity');
  return {
    config: value.config as StorageConnectionConfig,
    identity: { location, fileKey },
    ...(value.files === undefined ? {} : { files: readStorageCleanupFiles(value.files) }),
    ...(provisionOperationId ? { provisionOperationId } : {}),
    ...(formerPrimary ? { formerPrimary } : {}),
  };
}

export function readScheduledStorageRetirement(value: unknown): ScheduledStorageRetirement {
  if (
    !isRecord(value) ||
    !isStorageOperationName(value.targetId) ||
    !isStorageOperationName(value.operationId) ||
    typeof value.expectedRevision !== 'number' ||
    !Number.isSafeInteger(value.expectedRevision) ||
    value.expectedRevision < 1 ||
    (value.retireAt !== null &&
      (typeof value.retireAt !== 'number' ||
        !Number.isSafeInteger(value.retireAt) ||
        value.retireAt <= 0))
  )
    throw new Error('Invalid scheduled storage retirement');
  return {
    targetId: value.targetId,
    operationId: value.operationId,
    expectedRevision: value.expectedRevision,
    retireAt: value.retireAt,
    ...(value.schedule === undefined
      ? {}
      : { schedule: storageRetirementScheduleSchema.parse(value.schedule) }),
    ...(value.cleanupProof === undefined
      ? {}
      : { cleanupProof: readCleanupProof(value.cleanupProof) }),
  };
}

export function isMigrationRetirement(
  storageCreations: StorageLayout['storageCreations'],
  entry: ScheduledStorageRetirement,
): boolean {
  return !!storageCreations?.some(
    ({ state, sourceId, sourceRetirementId }) =>
      state === 'completed' &&
      sourceId === entry.targetId &&
      sourceRetirementId === entry.operationId,
  );
}

export function retirementScheduleAfterPrimaryChange(
  layout: StorageLayout,
  targetId: string,
  retireAt = Date.now() + storageRetirementDelayMs,
) {
  if (targetId === layout.primaryStorageId) return layout.scheduledRetirements;
  return layout.scheduledRetirements?.map((entry) => {
    if (!isMigrationRetirement(layout.storageCreations, entry)) return entry;
    if (entry.targetId === targetId) return { ...entry, retireAt: null };
    if (entry.targetId === layout.primaryStorageId) return { ...entry, retireAt };
    return entry;
  });
}

export function readRetiredStorage(value: unknown): RetiredStorageRecord {
  if (
    !isRecord(value) ||
    (value.type !== 'standard' && value.type !== 'auxiliary') ||
    typeof value.format !== 'string' ||
    typeof value.formatVersion !== 'number' ||
    !isStorageOperationName(value.id) ||
    !isStorageOperationName(value.operationId) ||
    typeof value.formatComment !== 'string' ||
    !value.formatComment.trim() ||
    typeof value.expectedRevision !== 'number' ||
    !Number.isSafeInteger(value.expectedRevision) ||
    value.expectedRevision < 1 ||
    typeof value.retiredRevision !== 'number' ||
    !Number.isSafeInteger(value.retiredRevision) ||
    value.retiredRevision !== value.expectedRevision + 1 ||
    (value.scheduledFromRevision !== undefined &&
      (typeof value.scheduledFromRevision !== 'number' ||
        !Number.isSafeInteger(value.scheduledFromRevision) ||
        value.scheduledFromRevision < 1 ||
        value.scheduledFromRevision >= value.expectedRevision ||
        value.cleanupNotBefore === undefined)) ||
    (value.cleanupNotBefore !== undefined &&
      (typeof value.cleanupNotBefore !== 'number' ||
        !Number.isSafeInteger(value.cleanupNotBefore) ||
        value.cleanupNotBefore <= 0))
  )
    throw new Error('Invalid retired storage instance');
  const { type, format, formatVersion } = value;
  if (!storageInstanceSerial({ type, format, formatVersion }, value.id))
    throw new Error('Retired storage instance ID does not match its format');
  return {
    id: value.id,
    type,
    format,
    formatVersion,
    formatComment: value.formatComment,
    operationId: value.operationId,
    expectedRevision: value.expectedRevision,
    retiredRevision: value.retiredRevision,
    ...(value.scheduledFromRevision === undefined
      ? {}
      : { scheduledFromRevision: value.scheduledFromRevision }),
    ...(value.cleanupNotBefore === undefined ? {} : { cleanupNotBefore: value.cleanupNotBefore }),
    ...(value.schedule === undefined
      ? {}
      : { schedule: storageRetirementScheduleSchema.parse(value.schedule) }),
    ...(value.cleanupProof === undefined
      ? {}
      : { cleanupProof: readCleanupProof(value.cleanupProof) }),
  };
}

export function storageRetirementReplay(
  layout: StorageLayout,
  request: StorageRetirementRequest,
): RetiredStorageRecord | undefined {
  const previous = layout.retiredStorages?.find(
    ({ operationId }) => operationId === request.operationId,
  );
  if (
    previous &&
    (previous.id !== request.targetId || previous.expectedRevision !== request.expectedRevision)
  )
    throw new Error('storage_control_operation_conflict');
  return previous;
}

export function storageRetirementTarget(
  layout: StorageLayout,
  primaryId: string,
  request: StorageRetirementRequest,
): StorageInstanceConfiguration {
  if (layout.configRevision !== request.expectedRevision)
    throw new Error('storage_config_revision_conflict');
  if (layout.primaryStorageId !== primaryId) throw new Error('storage_primary_route_changed');
  if (request.targetId === primaryId) throw new Error('storage_retirement_primary');
  if (layout.pendingPublication) throw new Error('storage_publication_pending');
  if (
    layout.storageCommands?.some(({ operationId }) => operationId === request.operationId) ||
    layout.publications?.some(({ request: prior }) => prior.operationId === request.operationId) ||
    layout.storageCreations?.some(({ operationId }) => operationId === request.operationId)
  )
    throw new Error('storage_control_operation_conflict');
  if (
    layout.scheduledRetirements?.some(
      (entry) =>
        (entry.targetId === request.targetId && entry.operationId !== request.operationId) ||
        (entry.operationId === request.operationId &&
          (entry.targetId !== request.targetId ||
            entry.retireAt === null ||
            entry.retireAt > Date.now())),
    )
  )
    throw new Error('storage_retirement_in_progress');
  const target = layout.activeStorages.find(({ id }) => id === request.targetId);
  if (!target) throw new Error('storage_retirement_target_unavailable');
  return target;
}

export async function persistStorageRetirement(
  layoutStore: StorageLayoutStore,
  mutate: StorageRetirementMutation,
  primaryId: string,
  request: StorageRetirementRequest,
  proof: (
    layout: StorageLayout,
    instance: StorageInstanceConfiguration,
  ) => Promise<StorageCleanupProof | undefined>,
): Promise<RetiredStorageRecord> {
  try {
    return await mutate(async (layout) => {
      if (!layout) throw new Error('storage_layout_missing');
      const replay = storageRetirementReplay(layout, request);
      if (replay) return { value: replay };
      const target = storageRetirementTarget(layout, primaryId, request);
      const { config: _, ...instance } = target;
      const scheduled = layout.scheduledRetirements?.find(
        (entry) => entry.operationId === request.operationId,
      );
      const cleanupProof = (await proof(layout, target)) ?? scheduled?.cleanupProof;
      const retiredRevision = layout.configRevision + 1;
      const retired: RetiredStorageRecord = {
        ...instance,
        operationId: request.operationId,
        expectedRevision: request.expectedRevision,
        retiredRevision,
        ...(cleanupProof ? { cleanupProof } : {}),
        ...(scheduled
          ? {
              scheduledFromRevision: scheduled.expectedRevision,
              cleanupNotBefore:
                Date.now() +
                (scheduled.schedule ?? defaultStorageRetirementSchedule).retainHours *
                  storageLifecycleHourMs,
              ...(scheduled.schedule && { schedule: scheduled.schedule }),
            }
          : {}),
      };
      const managed = layout.managedInstances ? { ...layout.managedInstances } : undefined;
      const identities = layout.synchronousStorageIdentities
        ? { ...layout.synchronousStorageIdentities }
        : undefined;
      const replication = layout.replication;
      const seeds = replication?.seeds ? { ...replication.seeds } : undefined;
      if (managed) delete managed[instance.id];
      if (identities) delete identities[instance.id];
      if (seeds) delete seeds[instance.id];
      return {
        value: retired,
        next: {
          ...layout,
          configRevision: retiredRevision,
          activeStorages: layout.activeStorages.filter(({ id }) => id !== instance.id),
          ...(layout.synchronousStorageIds && {
            synchronousStorageIds: layout.synchronousStorageIds.filter((id) => id !== instance.id),
          }),
          ...(identities && { synchronousStorageIdentities: identities }),
          ...(managed ? { managedInstances: managed } : {}),
          ...(replication
            ? {
                replication: {
                  ...replication,
                  targets: replication.targets.filter((id) => id !== instance.id),
                  ...(seeds ? { seeds } : {}),
                },
              }
            : {}),
          retiredStorages: [...(layout.retiredStorages ?? []), retired],
          ...(scheduled && {
            scheduledRetirements: layout.scheduledRetirements!.filter(
              (entry) => entry.operationId !== scheduled.operationId,
            ),
          }),
        },
      };
    });
  } catch (error) {
    // The private receipt can fail after db.json has committed the retirement.
    const layout = await layoutStore.read().catch(() => undefined);
    const committed = layout && storageRetirementReplay(layout, request);
    if (committed) return committed;
    throw error;
  }
}
