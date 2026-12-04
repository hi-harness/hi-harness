import type { StorageBackend } from './backend.js';
import type {
  StorageLayout,
  StorageInstanceConfiguration,
  StoragePublicationCompletion,
  StoragePublicationQueue,
} from './layout.js';
import {
  storageMigrationAliases,
  storageMigrationIdentityMatches,
  type StorageMigrationCopyEvidence,
  type StorageMigrationIdentity,
} from './migration.js';
import type { StorageReplicationPoint } from './replication.js';
import { retirementScheduleAfterPrimaryChange } from './retirement.js';
import {
  publishedStorageEpoch,
  verifyStorageEpoch,
  type VerifiedStorageEpoch,
} from './storage-epoch.js';
import { isStorageOperationName, readReplicationPoint } from './storage-control-state.js';

export interface StoragePublicationRequest {
  readonly operationId: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly expectedRevision: number;
  readonly evidence: StorageMigrationCopyEvidence;
}

type StoragePublicationOperation = Omit<StoragePublicationRequest, 'evidence'>;

interface StoragePublicationIdentities {
  readonly sourceIdentity: StorageMigrationIdentity;
  readonly targetIdentity: StorageMigrationIdentity;
}

type OnlineStoragePublication = StoragePublicationOperation &
  StoragePublicationIdentities & {
    readonly online: StorageReplicationPoint;
  };

type SynchronousStoragePublication = StoragePublicationOperation &
  StoragePublicationIdentities & {
    readonly synchronous: 'restart' | 'online';
    readonly online?: undefined;
    readonly schemaVersion?: undefined;
    readonly digest?: undefined;
  };

export type PendingStoragePublication = StoragePublicationOperation &
  StoragePublicationIdentities &
  (
    | SynchronousStoragePublication
    | {
        readonly synchronous?: undefined;
        readonly online?: undefined;
        readonly schemaVersion: number;
        readonly digest: string;
      }
    | {
        readonly synchronous?: undefined;
        readonly online: StorageReplicationPoint;
        readonly schemaVersion?: number;
        readonly digest?: string;
      }
  );

const rejectionReasons = [
  'configuration_changed',
  'backend_unavailable',
  'source_changed',
  'target_changed',
  'verification_failed',
] as const;

type RejectionReason = (typeof rejectionReasons)[number];
export type PublicationResult =
  | { readonly state: 'committed' }
  | { readonly state: 'rejected'; readonly reason: RejectionReason };

export interface StoragePublicationRecord {
  readonly request: PendingStoragePublication;
  readonly result: PublicationResult;
  readonly closedEpoch?: {
    readonly head: StorageReplicationPoint;
    readonly nextEpoch: string;
    readonly missedFollowers: readonly string[];
  };
}

export type StoragePublicationStatus = Omit<StoragePublicationRequest, 'evidence'> &
  ({ readonly state: 'pending' } | PublicationResult);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readIdentity(value: unknown): StorageMigrationIdentity {
  if (
    !isRecord(value) ||
    typeof value.location !== 'string' ||
    !value.location ||
    value.location.length > 4096 ||
    (value.fileKey !== undefined &&
      (typeof value.fileKey !== 'string' || !value.fileKey || value.fileKey.length > 4096))
  )
    throw new Error('Invalid storage publication identity');
  return {
    location: value.location,
    ...(value.fileKey === undefined ? {} : { fileKey: value.fileKey }),
  };
}

export function readPendingStoragePublication(value: unknown): PendingStoragePublication {
  if (
    !isRecord(value) ||
    typeof value.operationId !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value.operationId) ||
    typeof value.sourceId !== 'string' ||
    typeof value.targetId !== 'string' ||
    !value.sourceId ||
    !value.targetId ||
    value.sourceId === value.targetId ||
    typeof value.expectedRevision !== 'number' ||
    !Number.isSafeInteger(value.expectedRevision) ||
    value.expectedRevision < 1
  )
    throw new Error('Invalid storage publication request');
  const sourceIdentity = readIdentity(value.sourceIdentity);
  const targetIdentity = readIdentity(value.targetIdentity);
  if (storageMigrationAliases(sourceIdentity, targetIdentity))
    throw new Error('storage_migration_alias');
  const intent = {
    operationId: value.operationId,
    sourceId: value.sourceId,
    targetId: value.targetId,
    expectedRevision: value.expectedRevision,
    sourceIdentity,
    targetIdentity,
  };
  if (value.synchronous !== undefined) {
    if (
      (value.synchronous !== 'restart' && value.synchronous !== 'online') ||
      value.online !== undefined ||
      value.schemaVersion !== undefined ||
      value.digest !== undefined
    ) {
      throw new Error('Invalid synchronous storage publication');
    }
    return { ...intent, synchronous: value.synchronous };
  }
  const online = value.online === undefined ? undefined : readReplicationPoint(value.online);
  if (online && value.schemaVersion === undefined && value.digest === undefined)
    return { ...intent, online };
  if (
    typeof value.schemaVersion !== 'number' ||
    !Number.isSafeInteger(value.schemaVersion) ||
    value.schemaVersion < 0 ||
    typeof value.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.digest)
  )
    throw new Error('Invalid storage publication fingerprint');
  return {
    ...intent,
    schemaVersion: value.schemaVersion,
    digest: value.digest,
    ...(online ? { online } : {}),
  };
}

export function readStoragePublicationRecord(value: unknown): StoragePublicationRecord {
  if (!isRecord(value) || !isRecord(value.result))
    throw new Error('Invalid storage publication record');
  const request = readPendingStoragePublication(value.request);
  const result = value.result;
  if (result.state === 'committed') {
    const boundary = value.closedEpoch;
    if (boundary === undefined) return { request, result: { state: 'committed' } };
    if (!request.online || !isRecord(boundary))
      throw new Error('Invalid closed storage replication epoch');
    const head = readReplicationPoint(boundary.head);
    const { nextEpoch, missedFollowers } = boundary;
    if (
      head.epoch !== request.online.epoch ||
      head.sequence < request.online.sequence ||
      !isStorageOperationName(nextEpoch) ||
      nextEpoch === head.epoch ||
      !Array.isArray(missedFollowers) ||
      !missedFollowers.length ||
      !missedFollowers.every(isStorageOperationName) ||
      new Set(missedFollowers).size !== missedFollowers.length ||
      missedFollowers.includes(request.sourceId) ||
      missedFollowers.includes(request.targetId)
    )
      throw new Error('Invalid closed storage replication epoch');
    return {
      request,
      result: { state: 'committed' },
      closedEpoch: { head, nextEpoch, missedFollowers },
    };
  }
  const reason = rejectionReasons.find((reason) => reason === result.reason);
  if (result.state !== 'rejected' || reason === undefined || value.closedEpoch !== undefined)
    throw new Error('Invalid storage publication outcome');
  return { request, result: { state: 'rejected', reason } };
}

/** A missed follower is replaceable only across a proven, uninterrupted lineage. */
export function storageRebaselineWithinBoundary(
  layout: StorageLayout,
  id: string,
  point: StorageReplicationPoint,
): boolean {
  const transition = layout.replication?.transition;
  if (!transition?.requiresBaseline?.includes(id)) return false;
  if (transition.previous.epoch === point.epoch)
    return point.sequence <= transition.previous.sequence;
  let nextEpoch = transition.previous.epoch;
  for (const { closedEpoch } of [...(layout.publications ?? [])].reverse()) {
    if (closedEpoch?.nextEpoch !== nextEpoch) continue;
    if (!closedEpoch.missedFollowers.includes(id)) return false;
    if (closedEpoch.head.epoch === point.epoch) return point.sequence <= closedEpoch.head.sequence;
    nextEpoch = closedEpoch.head.epoch;
  }
  return false;
}

function status(
  { operationId, sourceId, targetId, expectedRevision }: PendingStoragePublication,
  result: { readonly state: 'pending' } | PublicationResult,
): StoragePublicationStatus {
  return { operationId, sourceId, targetId, expectedRevision, ...result };
}

export function lastStoragePublication(
  layout: StorageLayout,
): StoragePublicationStatus | undefined {
  if (layout.pendingPublication) return status(layout.pendingPublication, { state: 'pending' });
  const last = layout.publications?.at(-1);
  return last && status(last.request, last.result);
}

/** Failed requests still bind the registered instance to its original physical data. */
export function expectedStorageIdentity(
  layout: StorageLayout,
  instanceId: string,
): StorageMigrationIdentity | undefined {
  const synchronous = layout.synchronousStorageIdentities?.[instanceId];
  if (synchronous) return synchronous;
  function boundIdentity(request: PendingStoragePublication) {
    if (request.sourceId === instanceId) return request.sourceIdentity;
    if (request.targetId === instanceId) return request.targetIdentity;
    return undefined;
  }
  for (const { request } of layout.publications ?? []) {
    const identity = boundIdentity(request);
    if (identity) return identity;
  }
  const creation = layout.storageCreations?.find(
    (entry) => entry.state === 'completed' && entry.sourceId === instanceId,
  );
  if (creation) return creation.sourceIdentity;
  return layout.pendingPublication && boundIdentity(layout.pendingPublication);
}

/** Bind the default former primary to the file used by its committed handoff. */
export function committedFormerPrimaryIdentity(
  layout: StorageLayout,
  instanceId: string,
): StorageMigrationIdentity | undefined {
  for (const { request, result } of layout.publications ?? []) {
    if (
      request.sourceId === instanceId &&
      (request.online || request.synchronous) &&
      result.state === 'committed'
    )
      return request.sourceIdentity;
  }
  return layout.storageCreations?.find(
    (creation) =>
      creation.state === 'completed' && creation.makePrimary && creation.sourceId === instanceId,
  )?.sourceIdentity;
}

export function finishStoragePublication(
  layout: StorageLayout,
  result: PublicationResult,
  epoch?: VerifiedStorageEpoch,
): StorageLayout {
  const { pendingPublication: request, ...rest } = layout;
  if (!request) throw new Error('storage_publication_not_pending');
  if (result.state === 'committed' && request.online && (!layout.replication || !epoch))
    throw new Error('storage_replication_publication_missing_epoch');
  const closedEpoch =
    result.state === 'committed' && epoch?.requiresBaseline?.length
      ? { head: epoch.previous, nextEpoch: epoch.epoch, missedFollowers: epoch.requiresBaseline }
      : undefined;
  const scheduledRetirements =
    result.state === 'committed'
      ? retirementScheduleAfterPrimaryChange(layout, request.targetId)
      : layout.scheduledRetirements;
  return {
    ...rest,
    configRevision: layout.configRevision + 1,
    primaryStorageId: result.state === 'committed' ? request.targetId : layout.primaryStorageId,
    ...(scheduledRetirements && { scheduledRetirements }),
    publications: [
      ...(layout.publications ?? []),
      { request, result, ...(closedEpoch ? { closedEpoch } : {}) },
    ],
    ...(epoch && layout.replication
      ? {
          replication: publishedStorageEpoch(
            layout.primaryStorageId,
            request.targetId,
            layout.replication,
            epoch,
          ),
        }
      : {}),
  };
}

export function largestRejectedPublication(): PublicationResult {
  const reason = rejectionReasons.reduce((longest, item) =>
    item.length > longest.length ? item : longest,
  );
  return { state: 'rejected', reason };
}

export async function queueStoragePublication(
  queue: StoragePublicationQueue,
  primaryStorageId: string,
  backends: ReadonlyMap<string, StorageBackend>,
  identifyForReopen: (
    instance: StorageInstanceConfiguration,
  ) => Promise<StorageMigrationIdentity | undefined>,
  input: StoragePublicationRequest | OnlineStoragePublication | SynchronousStoragePublication,
): Promise<StoragePublicationStatus> {
  const request = readPendingStoragePublication(
    'evidence' in input
      ? {
          operationId: input.operationId,
          sourceId: input.sourceId,
          targetId: input.targetId,
          expectedRevision: input.expectedRevision,
          sourceIdentity: input.evidence.sourceIdentity,
          targetIdentity: input.evidence.targetIdentity,
          schemaVersion: input.evidence.fingerprint.schemaVersion,
          digest: input.evidence.fingerprint.sha256,
        }
      : input,
  );
  return queue(async (current) => {
    if (!current) throw new Error('storage_layout_missing');
    const previous = current.publications?.find(
      (record) => record.request.operationId === request.operationId,
    );
    const pending = current.pendingPublication;
    const replay =
      previous?.request ?? (pending?.operationId === request.operationId ? pending : undefined);
    if (replay) {
      if (JSON.stringify(replay) !== JSON.stringify(request))
        throw new Error('storage_publication_operation_conflict');
      return { value: status(request, previous?.result ?? { state: 'pending' }) };
    }
    if (pending) throw new Error('storage_publication_pending');
    if (request.synchronous && !isSynchronousPublication(current, request))
      throw new Error('storage_publication_invalid_target');
    if (!request.synchronous && current.replication?.epoch !== request.online?.epoch)
      throw new Error('storage_replication_publication_requires_current_epoch');
    if (current.storageCommands?.some(({ operationId }) => operationId === request.operationId))
      throw new Error('storage_publication_operation_conflict');
    if (current.configRevision !== request.expectedRevision)
      throw new Error('storage_config_revision_conflict');
    if (current.primaryStorageId !== request.sourceId || primaryStorageId !== request.sourceId)
      throw new Error('storage_publication_source_changed');
    const sourceInstance = current.activeStorages.find(({ id }) => id === request.sourceId);
    const targetInstance = current.activeStorages.find(({ id }) => id === request.targetId);
    if (!sourceInstance || targetInstance?.type !== 'standard')
      throw new Error('storage_publication_invalid_target');
    const sourceIdentity = expectedStorageIdentity(current, request.sourceId);
    const targetIdentity = expectedStorageIdentity(current, request.targetId);
    if (
      (sourceIdentity &&
        !storageMigrationIdentityMatches(sourceIdentity, request.sourceIdentity)) ||
      (targetIdentity && !storageMigrationIdentityMatches(targetIdentity, request.targetIdentity))
    )
      throw new Error('storage_publication_identity_changed');
    const source = backends.get(request.sourceId)?.migration;
    const targetBackend = backends.get(request.targetId);
    const target = targetBackend?.migration;
    if (!source || !target || !targetBackend)
      throw new Error('storage_publication_backend_unavailable');
    const [actualSource, actualTarget, configuredSource, configuredTarget] = await Promise.all([
      source.identify(),
      target.identify(),
      identifyForReopen(sourceInstance),
      identifyForReopen(targetInstance),
    ]);
    if (!configuredSource || !configuredTarget)
      throw new Error('storage_publication_preflight_unavailable');
    if (
      !storageMigrationIdentityMatches(request.sourceIdentity, actualSource) ||
      !storageMigrationIdentityMatches(request.targetIdentity, actualTarget) ||
      !storageMigrationIdentityMatches(configuredSource, actualSource) ||
      !storageMigrationIdentityMatches(configuredTarget, actualTarget)
    )
      throw new Error('storage_publication_identity_changed');
    if (storageMigrationAliases(actualSource, actualTarget))
      throw new Error('storage_migration_alias');
    if (request.synchronous === 'online') {
      await checkSynchronousTarget(targetBackend);
      if (!storageMigrationIdentityMatches(actualTarget, await target.identify()))
        throw new Error('storage_publication_identity_changed');
      const result = { state: 'committed' } as const;
      return {
        value: status(request, result),
        next: finishStoragePublication({ ...current, pendingPublication: request }, result),
      };
    }
    return {
      value: status(request, { state: 'pending' }),
      next: {
        ...current,
        configRevision: current.configRevision + 1,
        pendingPublication: request,
      },
    };
  });
}

async function checkSynchronousTarget(target: StorageBackend): Promise<void> {
  if (target.synchronousWrites?.checkHealth) return target.synchronousWrites.checkHealth();
  if (!target.check) throw new Error('storage_publication_health_unavailable');
  await target.check();
}

function isSynchronousPublication(
  layout: StorageLayout,
  { sourceId, targetId }: StoragePublicationOperation,
): boolean {
  return (
    !layout.replication &&
    layout.synchronousStorageIds?.includes(sourceId) === true &&
    layout.synchronousStorageIds.includes(targetId)
  );
}

async function verifyPublication(
  current: StorageLayout,
  request: PendingStoragePublication,
  backends: ReadonlyMap<string, StorageBackend>,
  identityFailures: ReadonlySet<string>,
): Promise<{ result: PublicationResult; epoch?: VerifiedStorageEpoch }> {
  if (
    current.configRevision !== request.expectedRevision + 1 ||
    current.primaryStorageId !== request.sourceId ||
    !current.activeStorages.some(
      ({ id, type }) => id === request.targetId && type === 'standard',
    ) ||
    (request.synchronous && !isSynchronousPublication(current, request))
  )
    return { result: { state: 'rejected', reason: 'configuration_changed' } };
  if (identityFailures.has(request.targetId))
    return { result: { state: 'rejected', reason: 'target_changed' } };
  const source = backends.get(request.sourceId)?.migration;
  const targetBackend = backends.get(request.targetId);
  const target = targetBackend?.migration;
  if (!source || !target || !targetBackend)
    return { result: { state: 'rejected', reason: 'backend_unavailable' } };
  try {
    const [sourceIdentity, targetIdentity] = await Promise.all([
      source.identify(),
      target.identify(),
    ]);
    if (
      storageMigrationAliases(sourceIdentity, targetIdentity) ||
      !storageMigrationIdentityMatches(request.sourceIdentity, sourceIdentity)
    )
      return { result: { state: 'rejected', reason: 'source_changed' } };
    if (!storageMigrationIdentityMatches(request.targetIdentity, targetIdentity))
      return { result: { state: 'rejected', reason: 'target_changed' } };
    let epoch: VerifiedStorageEpoch | undefined;
    if (request.online) {
      epoch = await verifyStorageEpoch(current, request.targetId, request.online, backends);
      if (!epoch) return { result: { state: 'rejected', reason: 'verification_failed' } };
    } else if (request.synchronous) {
      await checkSynchronousTarget(targetBackend);
    } else {
      const [sourceFingerprint, targetFingerprint] = await Promise.all([
        source.inspect(),
        target.inspect(),
      ]);
      if (
        request.schemaVersion !== sourceFingerprint.schemaVersion ||
        request.digest !== sourceFingerprint.sha256
      )
        return { result: { state: 'rejected', reason: 'source_changed' } };
      if (
        request.schemaVersion !== targetFingerprint.schemaVersion ||
        request.digest !== targetFingerprint.sha256
      )
        return { result: { state: 'rejected', reason: 'target_changed' } };
    }
    // Verify file identity again after both backend checkpoints have been read.
    const [sourceAfter, targetAfter] = await Promise.all([source.identify(), target.identify()]);
    if (!storageMigrationIdentityMatches(sourceIdentity, sourceAfter))
      return { result: { state: 'rejected', reason: 'source_changed' } };
    if (!storageMigrationIdentityMatches(targetIdentity, targetAfter))
      return { result: { state: 'rejected', reason: 'target_changed' } };
    return { result: { state: 'committed' }, ...(epoch ? { epoch } : {}) };
  } catch {
    return { result: { state: 'rejected', reason: 'verification_failed' } };
  }
}

/** Caller owns the Runtime process fence and has opened both backends before accepting requests. */
export async function publishPendingStorage(
  complete: StoragePublicationCompletion,
  current: StorageLayout,
  backends: ReadonlyMap<string, StorageBackend>,
  identityFailures: ReadonlySet<string>,
): Promise<StorageLayout> {
  const request = current.pendingPublication;
  if (!request) return current;
  const { result, epoch } = await verifyPublication(current, request, backends, identityFailures);
  return complete(current, result, epoch);
}
