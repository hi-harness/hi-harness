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

export interface StoragePublicationRequest {
  readonly operationId: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly expectedRevision: number;
  readonly evidence: StorageMigrationCopyEvidence;
}

export interface PendingStoragePublication extends Omit<StoragePublicationRequest, 'evidence'> {
  readonly sourceIdentity: StorageMigrationIdentity;
  readonly targetIdentity: StorageMigrationIdentity;
  readonly schemaVersion: number;
  readonly digest: string;
}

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
    value.expectedRevision < 1 ||
    typeof value.schemaVersion !== 'number' ||
    !Number.isSafeInteger(value.schemaVersion) ||
    value.schemaVersion < 0 ||
    typeof value.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.digest)
  )
    throw new Error('Invalid storage publication request');
  const sourceIdentity = readIdentity(value.sourceIdentity);
  const targetIdentity = readIdentity(value.targetIdentity);
  if (storageMigrationAliases(sourceIdentity, targetIdentity))
    throw new Error('storage_migration_alias');
  return {
    operationId: value.operationId,
    sourceId: value.sourceId,
    targetId: value.targetId,
    expectedRevision: value.expectedRevision,
    sourceIdentity,
    targetIdentity,
    schemaVersion: value.schemaVersion,
    digest: value.digest,
  };
}

export function readStoragePublicationRecord(value: unknown): StoragePublicationRecord {
  if (!isRecord(value) || !isRecord(value.result))
    throw new Error('Invalid storage publication record');
  const request = readPendingStoragePublication(value.request);
  const result = value.result;
  if (result.state === 'committed') return { request, result: { state: 'committed' } };
  const reason = rejectionReasons.find((reason) => reason === result.reason);
  if (result.state !== 'rejected' || reason === undefined)
    throw new Error('Invalid storage publication outcome');
  return { request, result: { state: 'rejected', reason } };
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
  function boundIdentity(request: PendingStoragePublication) {
    if (request.sourceId === instanceId) return request.sourceIdentity;
    if (request.targetId === instanceId) return request.targetIdentity;
    return undefined;
  }
  for (const { request } of layout.publications ?? []) {
    const identity = boundIdentity(request);
    if (identity) return identity;
  }
  return layout.pendingPublication && boundIdentity(layout.pendingPublication);
}

export function finishStoragePublication(
  layout: StorageLayout,
  result: PublicationResult,
): StorageLayout {
  const { pendingPublication: request, ...rest } = layout;
  if (!request) throw new Error('storage_publication_not_pending');
  return {
    ...rest,
    configRevision: layout.configRevision + 1,
    primaryStorageId: result.state === 'committed' ? request.targetId : layout.primaryStorageId,
    publications: [...(layout.publications ?? []), { request, result }],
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
  { evidence, ...input }: StoragePublicationRequest,
): Promise<StoragePublicationStatus> {
  const request = readPendingStoragePublication({
    ...input,
    sourceIdentity: evidence.sourceIdentity,
    targetIdentity: evidence.targetIdentity,
    schemaVersion: evidence.fingerprint.schemaVersion,
    digest: evidence.fingerprint.sha256,
  });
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
    const target = backends.get(request.targetId)?.migration;
    if (!source || !target) throw new Error('storage_publication_backend_unavailable');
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

async function verifyPublication(
  current: StorageLayout,
  request: PendingStoragePublication,
  backends: ReadonlyMap<string, StorageBackend>,
  identityFailures: ReadonlySet<string>,
): Promise<PublicationResult> {
  if (
    current.configRevision !== request.expectedRevision + 1 ||
    current.primaryStorageId !== request.sourceId ||
    !current.activeStorages.some(({ id, type }) => id === request.targetId && type === 'standard')
  )
    return { state: 'rejected', reason: 'configuration_changed' };
  if (identityFailures.has(request.targetId))
    return { state: 'rejected', reason: 'target_changed' };
  const source = backends.get(request.sourceId)?.migration;
  const target = backends.get(request.targetId)?.migration;
  if (!source || !target) return { state: 'rejected', reason: 'backend_unavailable' };
  try {
    const [sourceIdentity, targetIdentity] = await Promise.all([
      source.identify(),
      target.identify(),
    ]);
    if (
      storageMigrationAliases(sourceIdentity, targetIdentity) ||
      !storageMigrationIdentityMatches(request.sourceIdentity, sourceIdentity)
    )
      return { state: 'rejected', reason: 'source_changed' };
    if (!storageMigrationIdentityMatches(request.targetIdentity, targetIdentity))
      return { state: 'rejected', reason: 'target_changed' };
    const [sourceFingerprint, targetFingerprint] = await Promise.all([
      source.inspect(),
      target.inspect(),
    ]);
    if (
      request.schemaVersion !== sourceFingerprint.schemaVersion ||
      request.digest !== sourceFingerprint.sha256
    )
      return { state: 'rejected', reason: 'source_changed' };
    if (
      request.schemaVersion !== targetFingerprint.schemaVersion ||
      request.digest !== targetFingerprint.sha256
    )
      return { state: 'rejected', reason: 'target_changed' };
    // Verify file identity again after both backend checkpoints have been read.
    const [sourceAfter, targetAfter] = await Promise.all([source.identify(), target.identify()]);
    if (!storageMigrationIdentityMatches(sourceIdentity, sourceAfter))
      return { state: 'rejected', reason: 'source_changed' };
    if (!storageMigrationIdentityMatches(targetIdentity, targetAfter))
      return { state: 'rejected', reason: 'target_changed' };
    return { state: 'committed' };
  } catch {
    return { state: 'rejected', reason: 'verification_failed' };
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
  const result = await verifyPublication(current, request, backends, identityFailures);
  return complete(current, result);
}
