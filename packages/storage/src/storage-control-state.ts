import type { StorageLayout } from './layout.js';
import type { StorageMigrationFingerprint, StorageMigrationIdentity } from './migration.js';
import type { StorageReplicationPoint } from './replication.js';
import type { StorageSeed } from './replication-coordinator.js';

export function hasLegacyStandardTargets(layout: StorageLayout): boolean {
  return (
    layout.replication?.targets.some((target) =>
      layout.activeStorages.some(({ id, type }) => id === target && type === 'standard'),
    ) ?? false
  );
}

export interface StorageManagedInstance {
  readonly operationId: string;
  readonly ready: boolean;
  readonly identity?: StorageMigrationIdentity;
}

export interface StorageControlCommandRecord {
  readonly operationId: string;
  readonly action: 'create' | 'migrate';
  readonly targetId: string;
  readonly expectedRevision: number;
}

export interface StorageEpochTransition {
  readonly previous: StorageReplicationPoint;
  readonly verified: readonly string[];
  readonly requiresBaseline?: readonly string[];
}

export interface StorageReplicationLayout {
  readonly epoch: string;
  readonly targets: readonly string[];
  readonly seeds?: Readonly<Record<string, StorageSeed>>;
  readonly transition?: StorageEpochTransition;
}

const operationName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const digestPattern = /^[a-f0-9]{64}$/;

export function isStorageOperationName(value: unknown): value is string {
  return typeof value === 'string' && operationName.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function integer(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function ids(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(isStorageOperationName) &&
    new Set(value).size === value.length
  );
}

export function readReplicationPoint(value: unknown): StorageReplicationPoint {
  if (!record(value) || !isStorageOperationName(value.epoch) || !integer(value.sequence, 0))
    throw new Error('Invalid storage replication point');
  return { epoch: value.epoch, sequence: value.sequence };
}

function readIdentity(value: unknown): StorageMigrationIdentity {
  if (
    !record(value) ||
    typeof value.location !== 'string' ||
    !value.location ||
    value.location.length > 4096 ||
    (value.fileKey !== undefined &&
      (typeof value.fileKey !== 'string' || !value.fileKey || value.fileKey.length > 4096))
  )
    throw new Error('Invalid storage backend identity');
  return {
    location: value.location,
    ...(value.fileKey === undefined ? {} : { fileKey: value.fileKey }),
  };
}

export function readSynchronousStorageIdentities(
  value: unknown,
): Readonly<Record<string, StorageMigrationIdentity & { readonly fileKey: string }>> {
  if (!record(value)) throw new Error('Invalid synchronous storage identities');
  return Object.fromEntries(
    Object.entries(value).map(([id, entry]) => {
      const identity = readIdentity(entry);
      if (!isStorageOperationName(id) || !identity.fileKey)
        throw new Error('Invalid synchronous storage identity');
      return [id, { ...identity, fileKey: identity.fileKey }];
    }),
  );
}

function readFingerprint(value: unknown): StorageMigrationFingerprint {
  if (
    !record(value) ||
    !integer(value.schemaVersion, 0) ||
    !Array.isArray(value.datasets) ||
    typeof value.sha256 !== 'string' ||
    !digestPattern.test(value.sha256)
  )
    throw new Error('Invalid storage baseline fingerprint');
  const datasets = value.datasets.map((dataset: unknown) => {
    if (
      !record(dataset) ||
      typeof dataset.id !== 'string' ||
      !integer(dataset.rowCount, 0) ||
      typeof dataset.sha256 !== 'string' ||
      !digestPattern.test(dataset.sha256)
    )
      throw new Error('Invalid storage baseline dataset fingerprint');
    return { id: dataset.id, rowCount: dataset.rowCount, sha256: dataset.sha256 };
  });
  if (new Set(datasets.map(({ id }) => id)).size !== datasets.length)
    throw new Error('Invalid storage baseline dataset fingerprint');
  return { schemaVersion: value.schemaVersion, datasets, sha256: value.sha256 };
}

function readSeed(value: unknown): StorageSeed {
  if (!record(value)) throw new Error('Invalid storage baseline record');
  const point = readReplicationPoint(value.point);
  const previousPoint =
    value.previousPoint === undefined ? undefined : readReplicationPoint(value.previousPoint);
  if (previousPoint?.epoch === point.epoch)
    throw new Error('Invalid storage baseline recovery point');
  return {
    point,
    sourceIdentity: readIdentity(value.sourceIdentity),
    targetIdentity: readIdentity(value.targetIdentity),
    fingerprint: readFingerprint(value.fingerprint),
    ...(previousPoint ? { previousPoint } : {}),
  };
}

export function readStorageReplicationLayout(value: unknown): StorageReplicationLayout {
  if (!record(value) || !isStorageOperationName(value.epoch) || !ids(value.targets))
    throw new Error('Invalid storage replication configuration');
  let transition: StorageEpochTransition | undefined;
  if (value.transition !== undefined) {
    if (!record(value.transition) || !ids(value.transition.verified))
      throw new Error('Invalid storage replication transition');
    const { verified, requiresBaseline } = value.transition;
    if (
      requiresBaseline !== undefined &&
      (!ids(requiresBaseline) || requiresBaseline.some((id) => verified.includes(id)))
    )
      throw new Error('Invalid storage replication transition');
    transition = {
      previous: readReplicationPoint(value.transition.previous),
      verified,
      ...(requiresBaseline ? { requiresBaseline } : {}),
    };
    if (transition.previous.epoch === value.epoch)
      throw new Error('Invalid storage replication transition');
  }
  let seeds: Record<string, StorageSeed> | undefined;
  if (value.seeds !== undefined) {
    if (!record(value.seeds)) throw new Error('Invalid storage baseline records');
    seeds = Object.fromEntries(
      Object.entries(value.seeds).map(([id, seed]) => {
        const parsed = readSeed(seed);
        if (!(value.targets as string[]).includes(id) || parsed.point.epoch !== value.epoch)
          throw new Error('Invalid storage baseline record');
        return [id, parsed];
      }),
    );
  }
  return {
    epoch: value.epoch,
    targets: value.targets,
    ...(seeds ? { seeds } : {}),
    ...(transition ? { transition } : {}),
  };
}

export function readManagedStorageInstances(
  value: unknown,
): Record<string, StorageManagedInstance> {
  if (!record(value)) throw new Error('Invalid managed storage instances');
  const operations = new Set<string>();
  return Object.fromEntries(
    Object.entries(value).map(([id, instance]) => {
      if (
        !isStorageOperationName(id) ||
        !record(instance) ||
        !isStorageOperationName(instance.operationId) ||
        operations.has(instance.operationId) ||
        typeof instance.ready !== 'boolean'
      )
        throw new Error('Invalid managed storage instance');
      operations.add(instance.operationId);
      return [
        id,
        {
          operationId: instance.operationId,
          ready: instance.ready,
          ...(instance.identity === undefined ? {} : { identity: readIdentity(instance.identity) }),
        },
      ];
    }),
  );
}

export function readStorageControlCommands(value: unknown): StorageControlCommandRecord[] {
  if (!Array.isArray(value)) throw new Error('Invalid storage commands');
  const operationIds = new Set<string>();
  return value.map((entry: unknown) => {
    if (
      !record(entry) ||
      !isStorageOperationName(entry.operationId) ||
      operationIds.has(entry.operationId) ||
      !isStorageOperationName(entry.targetId) ||
      (entry.action !== 'create' && entry.action !== 'migrate') ||
      !integer(entry.expectedRevision, 1)
    )
      throw new Error('Invalid storage command');
    operationIds.add(entry.operationId);
    return {
      operationId: entry.operationId,
      targetId: entry.targetId,
      action: entry.action,
      expectedRevision: entry.expectedRevision,
    };
  });
}
