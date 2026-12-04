import type { DataScope, JsonValue, StorageInstanceUsage } from '@hh/contracts';
import type { StorageService } from './api.js';
import type {
  LegacyCollectionRouting,
  StorageDirectMigrationOptions,
  StorageMigrationBackend,
  StorageMigrationFingerprint,
  StorageMigrationIdentity,
  StorageMigrationMethod,
} from './migration.js';
import type { StorageAuxiliaryDelivery } from './replication-coordinator.js';
import type { StorageReplicationBackend } from './replication.js';

export type { StorageAuxiliaryDelivery } from './replication-coordinator.js';

export type StorageType = 'standard' | 'auxiliary';

export interface StorageFormatKey {
  readonly type: StorageType;
  readonly format: string;
  readonly formatVersion: number;
}

export type StorageConnectionConfig = Readonly<Record<string, JsonValue>>;

export interface StorageConfigSchema {
  readonly definition: JsonValue;
  parse(config: unknown): StorageConnectionConfig;
}

export type StorageOpenMode = 'create-or-adopt' | 'reopen' | 'provision-managed';

export interface StorageStartupMigrationProgress {
  readonly phase: 'schema' | 'copy' | 'check' | 'verify';
  readonly completed?: number;
  readonly total?: number;
  readonly operationId?: string;
  readonly canRecoverSource?: boolean;
}

export interface StorageOpenContext {
  readonly dataRoot: string;
  readonly instanceId: string;
  /** Published instances must already have durable backend data. */
  readonly mode: StorageOpenMode;
  readonly expectedIdentity?: StorageMigrationIdentity;
  readonly exclusive?: boolean;
  readonly legacyScope?: DataScope;
  readonly legacyWorkspaceId?: string;
  readonly reportStartupMigration?: (progress: StorageStartupMigrationProgress) => Promise<void>;
}

export interface StorageManagedProvisionContext extends StorageOpenContext {
  readonly managedOperationId: string;
}

export interface StorageFileUpgradeOptions extends StorageDirectMigrationOptions {
  /** Report evidence computed from the exact source snapshot used for the copy. */
  readonly onSourceFingerprint?: (fingerprint: StorageMigrationFingerprint) => void;
}

export type StorageLocalInspector = (
  config: StorageConnectionConfig,
  context: StorageOpenContext,
  includeUsage: boolean,
) => Promise<{ readonly directory: string; readonly usage?: StorageInstanceUsage }>;

export interface StorageFileUpgrade<Service extends StorageService = StorageService> {
  readonly source: StorageFormatKey & { readonly formatComment: string };
  readonly inspectLocal?: StorageLocalInspector;
  /** Identify a legacy file without loading its backend or opening it for writes. */
  identify(
    config: StorageConnectionConfig,
    context: StorageOpenContext,
  ): Promise<StorageMigrationIdentity>;
  /** Read a consistent source snapshot into an unpublished, operation-owned target. */
  copy(
    config: StorageConnectionConfig,
    context: StorageManagedProvisionContext,
    source: StorageMigrationIdentity & { readonly fileKey: string },
    options?: StorageFileUpgradeOptions,
  ): Promise<StorageBackend<Service>>;
}

export interface StorageCleanupFile {
  readonly name: string;
  readonly fileKey: string;
}

export interface StorageCleanupContext {
  readonly dataRoot: string;
  readonly instanceId: string;
  readonly operationId: string;
  readonly provisionOperationId?: string;
  readonly formerPrimary?: true;
  readonly expectedIdentity: StorageMigrationIdentity & { readonly fileKey: string };
  readonly protectedIdentities: readonly StorageMigrationIdentity[];
}

export interface StorageFileCleanup {
  /** Accept the original implicit database after a verified online primary switch. */
  readonly allowsFormerPrimary?: true;
  /** Remove accepts the earlier retirement inventory, including files that no longer exist. */
  readonly acceptsRetirementInventory?: true;
  inspect(
    config: StorageConnectionConfig,
    context: StorageCleanupContext,
  ): Promise<readonly StorageCleanupFile[]>;
  remove(
    config: StorageConnectionConfig,
    context: StorageCleanupContext,
    files: readonly StorageCleanupFile[],
  ): Promise<void>;
}

export class MissingStorageDataError extends Error {
  constructor(options?: ErrorOptions) {
    super('Storage backend data is missing', options);
  }
}

export interface StorageCheckResult {
  readonly schemaVersion: number;
  readonly rowCount: number;
  readonly mainBytes: number;
  readonly walBytes: number;
}

export class StorageCheckError extends Error {
  constructor(
    code: string,
    readonly metadata: Partial<StorageCheckResult>,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

export interface PreparedStorageWrite {
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export type StorageSynchronousTopology =
  | { readonly role: 'primary'; readonly targets: readonly StorageSynchronousWrites[] }
  | { readonly role: 'peer' };

export interface StorageSynchronousMutation {
  readonly operationId: string;
  readonly payload: unknown;
}

/** The owner drains routed writes before configuring any member of the topology. */
export interface StorageSynchronousWrites {
  /** Wire protocol advertised by adapters that interoperate across plugin packages. */
  readonly protocol?: string;
  acceptsWritesFrom?(primary: StorageSynchronousWrites): boolean;
  configure(topology: StorageSynchronousTopology | null): Promise<void>;
  /** Read the expected schema without scanning the database or comparing its contents. */
  checkHealth?(): Promise<void>;
  /** Validate and stage the backend's immutable payload without committing it. */
  prepare(mutation: StorageSynchronousMutation): Promise<PreparedStorageWrite>;
}

export interface StorageBackend<Service extends StorageService = StorageService> {
  readonly storage: Service;
  readonly migration?: StorageMigrationBackend;
  readonly replication?: StorageReplicationBackend;
  readonly synchronousWrites?: StorageSynchronousWrites;
  readonly auxiliary?: StorageAuxiliaryDelivery;
  /** Read usage from open handles when the backend owns the database locks. */
  inspectUsage?(): Promise<StorageInstanceUsage>;
  /** Check an instance and return its local metadata, or throw on failure. */
  check?(): Promise<StorageCheckResult>;
  close(): Promise<void>;
}

export interface StorageFormatRegistration<Service extends StorageService = StorageService>
  extends StorageFormatKey,
    LegacyCollectionRouting {
  readonly formatComment: string;
  readonly configSchema: StorageConfigSchema;
  /** Optional private-instance provisioning schema exposed to the installed host. */
  readonly managedConfigSchema?: StorageConfigSchema;
  /** Optional physical cleanup for a closed, retired application-managed instance. */
  readonly cleanup?: StorageFileCleanup;
  /** Inspect local data without provisioning or changing it. */
  readonly inspectLocal?: StorageLocalInspector;
  /** Physical migration from a known legacy format to this target. */
  readonly fileUpgrade?: StorageFileUpgrade<Service>;
  /** Identify existing backend data without opening it for writes or running schema work. */
  identify?(
    config: StorageConnectionConfig,
    context: StorageOpenContext,
  ): Promise<StorageMigrationIdentity>;
  /** Resume only an allocation proven to belong to the persisted reservation. */
  provisionManaged?(
    config: StorageConnectionConfig,
    context: StorageManagedProvisionContext,
  ): Promise<StorageBackend<Service>>;
  canCopyManagedFrom?(source: StorageFormatKey, method: StorageMigrationMethod): boolean;
  /** A logical copy that replaces the sole standard source; the copy must verify its data. */
  managedCopyReplacesSource?(source: StorageFormatKey, method: StorageMigrationMethod): boolean;
  /** Directly provision the unpublished, operation-owned destination from a quiescent source. */
  provisionManagedCopy?(
    config: StorageConnectionConfig,
    context: StorageManagedProvisionContext,
    source: StorageMigrationBackend,
    options?: StorageDirectMigrationOptions,
  ): Promise<StorageBackend<Service>>;
  create(
    config: StorageConnectionConfig,
    context: StorageOpenContext,
  ): Promise<StorageBackend<Service>>;
}

const formatName = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export function storageFormatKey(key: StorageFormatKey): string {
  const { type, format, formatVersion } = key;
  if (
    (type !== 'standard' && type !== 'auxiliary') ||
    typeof format !== 'string' ||
    !formatName.test(format) ||
    format.length > 64 ||
    !Number.isSafeInteger(formatVersion) ||
    formatVersion < 1
  )
    throw new Error('Invalid storage format key');
  return `${type}-${format}-${formatVersion}`;
}

export function storageInstanceSerial(key: StorageFormatKey, id: string): string | undefined {
  const prefixes = [storageFormatKey(key) + '-'];
  if (key.type === 'standard' && key.format === 'sqlite')
    prefixes.push('standard-sqlite-v' + key.formatVersion + '-');
  const prefix = prefixes.find((candidate) => id.startsWith(candidate));
  const suffix = prefix && id.slice(prefix.length);
  return suffix && suffix !== '000' && /^\d{3}$/.test(suffix) ? suffix : undefined;
}

/** Check the complete registration before it can enter a live registry. */
export function validateStorageFormatRegistration(registration: StorageFormatRegistration): void {
  if (!registration || typeof registration !== 'object')
    throw new Error('Invalid storage registration');
  const key = storageFormatKey(registration);
  const fileUpgrade = registration.fileUpgrade;
  if (
    typeof registration.formatComment !== 'string' ||
    !registration.formatComment.trim() ||
    typeof registration.configSchema?.parse !== 'function' ||
    registration.configSchema.definition === undefined ||
    (registration.managedConfigSchema !== undefined &&
      (typeof registration.managedConfigSchema?.parse !== 'function' ||
        registration.managedConfigSchema.definition === undefined)) ||
    (registration.inspectLocal !== undefined && typeof registration.inspectLocal !== 'function') ||
    (registration.identify !== undefined && typeof registration.identify !== 'function') ||
    (registration.provisionManaged !== undefined &&
      typeof registration.provisionManaged !== 'function') ||
    (registration.canCopyManagedFrom !== undefined &&
      typeof registration.canCopyManagedFrom !== 'function') ||
    (registration.managedCopyReplacesSource !== undefined &&
      typeof registration.managedCopyReplacesSource !== 'function') ||
    (registration.provisionManagedCopy !== undefined &&
      typeof registration.provisionManagedCopy !== 'function') ||
    (fileUpgrade !== undefined &&
      (fileUpgrade?.source?.type !== 'standard' ||
        typeof fileUpgrade.source.formatComment !== 'string' ||
        !fileUpgrade.source.formatComment.trim() ||
        storageFormatKey(fileUpgrade.source) === key ||
        (fileUpgrade.inspectLocal !== undefined &&
          typeof fileUpgrade.inspectLocal !== 'function') ||
        typeof fileUpgrade.identify !== 'function' ||
        typeof fileUpgrade.copy !== 'function')) ||
    (registration.cleanup !== undefined &&
      (typeof registration.cleanup?.inspect !== 'function' ||
        typeof registration.cleanup?.remove !== 'function' ||
        (registration.cleanup.allowsFormerPrimary !== undefined &&
          registration.cleanup.allowsFormerPrimary !== true) ||
        (registration.cleanup.acceptsRetirementInventory !== undefined &&
          registration.cleanup.acceptsRetirementInventory !== true))) ||
    typeof registration.create !== 'function'
  )
    throw new Error(`Invalid storage registration: ${key}`);
}
