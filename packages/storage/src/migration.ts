import type { DataScope } from '@hh/contracts';
import type { StorageFormatKey } from './backend.js';
import type { StorageReplicationPoint } from './replication.js';

export interface StorageMigrationIdentity {
  readonly location: string;
  readonly fileKey?: string;
}

export type StorageMigrationMethod = 'logical' | 'physical';

export interface StorageMigrationProgress {
  readonly completed: number;
  readonly total?: number;
}

export interface LegacyStorageRecordAddress {
  /** An empty agent ID denotes an account-level record. */
  readonly scope: DataScope;
  readonly collection: string;
  readonly id: string;
}

/** Dataset placement supplied by the source format for older records without a domain. */
export interface LegacyCollectionRouting {
  readonly legacyCollectionDomains?: Readonly<Record<string, string>>;
  resolveLegacyCollectionDomain?(address: LegacyStorageRecordAddress): string | undefined;
}

export interface StorageDirectMigrationOptions {
  readonly method?: StorageMigrationMethod;
  readonly onProgress?: (progress: StorageMigrationProgress) => void;
  readonly legacyRouting?: LegacyCollectionRouting;
}

export interface StorageMigrationDataset {
  readonly id: string;
  readonly rowCount: number;
  readonly sha256: string;
}

export interface StorageMigrationFingerprint {
  readonly schemaVersion: number;
  readonly datasets: readonly StorageMigrationDataset[];
  readonly sha256: string;
}

export type StorageMigrationRow = Readonly<
  Record<string, null | number | bigint | string | Uint8Array>
>;

export interface StorageMigrationSnapshot {
  readonly format: StorageFormatKey;
  readonly sourceIdentity: StorageMigrationIdentity;
  readonly fingerprint: StorageMigrationFingerprint;
  readonly byteLength: number;
  readonly sha256: string;
  readonly replicationPoint?: StorageReplicationPoint;
  bytes(): AsyncIterable<Uint8Array>;
  readDataset(id: string): AsyncIterable<readonly StorageMigrationRow[]>;
  close(): Promise<void>;
}

export interface StorageMigrationRestoreOptions {
  /** Required to replace an existing copy. The caller must keep the target out of service. */
  readonly expectedTarget?: StorageMigrationFingerprint;
}

export interface StorageFollowerRebaseline {
  readonly previousPoint: StorageReplicationPoint;
  readonly targetIdentity: StorageMigrationIdentity;
  readonly expectedTarget: StorageMigrationFingerprint;
}

export interface StorageMigrationBackend {
  identify(): Promise<StorageMigrationIdentity>;
  inspect(): Promise<StorageMigrationFingerprint>;
  snapshot(): Promise<StorageMigrationSnapshot>;
  restore(
    snapshot: StorageMigrationSnapshot,
    options?: StorageMigrationRestoreOptions,
  ): Promise<StorageMigrationFingerprint>;
  /** Replace a proven follower and commit its new checkpoint atomically with the data. */
  rebaseline?(
    snapshot: StorageMigrationSnapshot,
    proof: StorageFollowerRebaseline,
  ): Promise<StorageMigrationFingerprint>;
}

export interface StorageMigrationCopyEvidence {
  readonly sourceIdentity: StorageMigrationIdentity;
  readonly targetIdentity: StorageMigrationIdentity;
  readonly fingerprint: StorageMigrationFingerprint;
  readonly replicationPoint?: StorageReplicationPoint;
}

export function storageMigrationAliases(
  first: StorageMigrationIdentity,
  second: StorageMigrationIdentity,
): boolean {
  return (
    first.location === second.location ||
    (first.fileKey !== undefined && first.fileKey === second.fileKey)
  );
}

export function storageMigrationIdentityMatches(
  first: StorageMigrationIdentity,
  second: StorageMigrationIdentity,
): boolean {
  return first.location === second.location && first.fileKey === second.fileKey;
}

export function storageMigrationFingerprintMatches(
  first: StorageMigrationFingerprint,
  second: StorageMigrationFingerprint,
): boolean {
  return first.schemaVersion === second.schemaVersion && first.sha256 === second.sha256;
}

/** Compare the contents of two out-of-service instances without creating a snapshot. */
export async function verifyStorageMigration(
  source: StorageMigrationBackend,
  target: StorageMigrationBackend,
): Promise<void> {
  const [from, to] = await Promise.all([source.inspect(), target.inspect()]);
  if (!storageMigrationFingerprintMatches(from, to))
    throw new Error('storage_migration_target_mismatch');
}

/** Transfer a baseline while the caller keeps the destination out of service. */
export async function copyStorage(
  source: StorageMigrationBackend,
  target: StorageMigrationBackend,
  options?: StorageMigrationRestoreOptions,
): Promise<StorageMigrationCopyEvidence> {
  const [sourceIdentity, targetIdentity] = await Promise.all([
    source.identify(),
    target.identify(),
  ]);
  if (storageMigrationAliases(sourceIdentity, targetIdentity))
    throw new Error('storage_migration_alias');
  const snapshot = await source.snapshot();
  try {
    if (
      !storageMigrationIdentityMatches(sourceIdentity, snapshot.sourceIdentity) ||
      !storageMigrationIdentityMatches(targetIdentity, await target.identify())
    )
      throw new Error('storage_migration_identity_changed');
    const fingerprint = await target.restore(snapshot, options);
    if (!storageMigrationIdentityMatches(targetIdentity, await target.identify()))
      throw new Error('storage_migration_identity_changed');
    if (!storageMigrationFingerprintMatches(snapshot.fingerprint, fingerprint))
      throw new Error('storage_migration_target_mismatch');
    return {
      sourceIdentity,
      targetIdentity,
      fingerprint,
      ...(snapshot.replicationPoint ? { replicationPoint: snapshot.replicationPoint } : {}),
    };
  } finally {
    await snapshot.close();
  }
}
