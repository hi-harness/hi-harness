import { z } from 'zod';
import type { JsonValue } from './common.js';

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const format = z.strictObject({
  type: z.enum(['standard', 'auxiliary']),
  format: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
  formatVersion: z.number().int().positive(),
});
const expected = {
  operationId: identifier,
  expectedRevision: z.number().int().positive(),
};

export const storageInstancesCommandSchema = z.union([
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({
    ...expected,
    action: z.literal('create'),
    format,
    config: z.record(z.string(), z.json()),
  }),
  z.strictObject({
    ...expected,
    action: z.enum(['migrate', 'requestPrimary', 'retire', 'cleanup']),
    targetId: identifier,
  }),
]);

export type StorageInstancesCommand = z.infer<typeof storageInstancesCommandSchema>;
export type StorageInstanceAction = Extract<
  StorageInstancesCommand,
  { targetId: string }
>['action'];
export type StorageInstanceFormat = z.infer<typeof format>;

export interface StorageInstancesSnapshot {
  readonly configRevision: number;
  readonly primaryStorageId: string;
  readonly formats: readonly (StorageInstanceFormat & {
    readonly formatComment: string;
    readonly configSchema: JsonValue;
  })[];
  readonly instances: readonly (StorageInstanceFormat & {
    readonly id: string;
    readonly state: 'ready' | 'failed' | 'pending' | 'retired';
    readonly progress?: 'migrating' | 'catching_up' | 'caught_up' | 'failed';
    readonly actions: readonly StorageInstanceAction[];
    readonly cleanupOperation?: { readonly operationId: string; readonly expectedRevision: number };
  })[];
  readonly publication?: {
    readonly operationId: string;
    readonly targetId: string;
    readonly state: 'pending' | 'committed' | 'rejected';
  };
}

export interface StorageInstancesResult {
  readonly snapshot: StorageInstancesSnapshot;
  readonly restartRequired?: true;
}

export interface StorageInstancesController {
  execute(command: StorageInstancesCommand): Promise<StorageInstancesResult>;
}
