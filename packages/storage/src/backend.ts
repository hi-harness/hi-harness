import type { DataScope, JsonValue } from '@hh/contracts';
import type { StorageService } from './api.js';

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

export interface StorageOpenContext {
  readonly dataRoot: string;
  readonly instanceId: string;
  readonly exclusive?: boolean;
  readonly legacyScope?: DataScope;
  readonly legacyWorkspaceId?: string;
}

export interface StorageBackend<Service extends StorageService = StorageService> {
  readonly storage: Service;
  close(): Promise<void>;
}

export interface StorageFormatRegistration<Service extends StorageService = StorageService>
  extends StorageFormatKey {
  readonly formatComment: string;
  readonly configSchema: StorageConfigSchema;
  create(
    config: StorageConnectionConfig,
    context: StorageOpenContext,
  ): Promise<StorageBackend<Service>>;
}
