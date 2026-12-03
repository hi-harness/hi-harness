import type { DataScope, JsonValue } from '@hh/contracts';
import type { StorageService } from './api.js';
import type { StorageMigrationBackend, StorageMigrationIdentity } from './migration.js';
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

export type StorageOpenMode = 'create-or-adopt' | 'reopen';

export interface StorageOpenContext {
  readonly dataRoot: string;
  readonly instanceId: string;
  /** Published instances must already have durable backend data. */
  readonly mode: StorageOpenMode;
  readonly expectedIdentity?: StorageMigrationIdentity;
  readonly exclusive?: boolean;
  readonly legacyScope?: DataScope;
  readonly legacyWorkspaceId?: string;
}

export class MissingStorageDataError extends Error {
  constructor(options?: ErrorOptions) {
    super('Storage backend data is missing', options);
  }
}

export interface StorageBackend<Service extends StorageService = StorageService> {
  readonly storage: Service;
  readonly migration?: StorageMigrationBackend;
  readonly replication?: StorageReplicationBackend;
  readonly auxiliary?: StorageAuxiliaryDelivery;
  close(): Promise<void>;
}

export interface StorageFormatRegistration<Service extends StorageService = StorageService>
  extends StorageFormatKey {
  readonly formatComment: string;
  readonly configSchema: StorageConfigSchema;
  /** Optional private-instance provisioning schema exposed to the installed host. */
  readonly managedConfigSchema?: StorageConfigSchema;
  /** Identify existing backend data without opening it for writes or running schema work. */
  identify?(
    config: StorageConnectionConfig,
    context: StorageOpenContext,
  ): Promise<StorageMigrationIdentity>;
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

/** Check the complete registration before it can enter a live registry. */
export function validateStorageFormatRegistration(registration: StorageFormatRegistration): void {
  if (!registration || typeof registration !== 'object')
    throw new Error('Invalid storage registration');
  const key = storageFormatKey(registration);
  if (
    typeof registration.formatComment !== 'string' ||
    !registration.formatComment.trim() ||
    typeof registration.configSchema?.parse !== 'function' ||
    registration.configSchema.definition === undefined ||
    (registration.managedConfigSchema !== undefined &&
      (typeof registration.managedConfigSchema?.parse !== 'function' ||
        registration.managedConfigSchema.definition === undefined)) ||
    (registration.identify !== undefined && typeof registration.identify !== 'function') ||
    typeof registration.create !== 'function'
  )
    throw new Error(`Invalid storage registration: ${key}`);
}
