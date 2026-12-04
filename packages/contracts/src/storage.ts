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

export const defaultStorageRetirementSchedule = { delayHours: 24, retainHours: 72 } as const;
export const storageRetirementScheduleSchema = z.strictObject({
  delayHours: z.number().int().nonnegative(),
  retainHours: z.number().int().nonnegative(),
});
export type StorageRetirementSchedule = z.infer<typeof storageRetirementScheduleSchema>;

export const storageInstancesCommandSchema = z.union([
  z.strictObject({ action: z.literal('list'), includeLocalDetails: z.boolean().optional() }),
  z.strictObject({ action: z.literal('localDirectory'), instanceId: identifier }),
  z.strictObject({
    ...expected,
    action: z.literal('create'),
    format,
    config: z.record(z.string(), z.json()),
    copyMethod: z.enum(['logical', 'physical']).optional(),
    verifyData: z.boolean().optional(),
    makePrimary: z.boolean().optional(),
  }),
  z.strictObject({
    ...expected,
    action: z.literal('requestPrimary'),
    targetId: identifier,
    online: z.boolean().optional(),
  }),
  z.strictObject({
    ...expected,
    action: z.literal('retire'),
    targetId: identifier,
    delayed: z.boolean().optional(),
  }),
  z.strictObject({
    ...expected,
    action: z.literal('retire'),
    targetId: identifier,
    schedule: storageRetirementScheduleSchema,
  }),
  z.strictObject({
    ...expected,
    action: z.enum(['migrate', 'cleanup', 'dismissCleaned', 'retryCreate']),
    targetId: identifier,
  }),
]);

export type StorageInstancesCommand = z.infer<typeof storageInstancesCommandSchema>;
export type StorageInstanceAction = Extract<
  StorageInstancesCommand,
  { targetId: string }
>['action'];
export type StorageInstanceFormat = z.infer<typeof format>;

export interface StorageInstanceUsage {
  readonly databases: number;
  readonly tables: number;
  readonly bytes: number;
}

export interface StorageInstancesSnapshot {
  readonly configRevision: number;
  readonly primaryStorageId: string;
  readonly formats: readonly (StorageInstanceFormat & {
    readonly formatComment: string;
    readonly configSchema: JsonValue;
    readonly physicalCopyAvailable?: boolean;
    readonly makePrimaryAvailable?: boolean;
    /** This logical upgrade must make the new instance primary. */
    readonly makePrimaryRequired?: boolean;
  })[];
  readonly instances: readonly (StorageInstanceFormat & {
    readonly id: string;
    readonly state: 'ready' | 'failed' | 'pending' | 'retired';
    readonly progress?: 'migrating' | 'catching_up' | 'caught_up' | 'failed';
    readonly actions: readonly StorageInstanceAction[];
    readonly local?: { readonly usage?: StorageInstanceUsage };
    readonly onlinePrimaryAvailable?: boolean;
    readonly creation?: {
      readonly operationId: string;
      readonly state: 'pending' | 'running' | 'failed';
      readonly phase?: string;
      readonly error?: string;
    };
    readonly lifecycle?:
      | {
          readonly state: 'scheduled';
          readonly retireAt: number;
          readonly writing: boolean;
          readonly cleanupAt?: number;
        }
      | {
          readonly state: 'retained' | 'cleanup_pending' | 'cleanup_blocked';
          readonly cleanupAt: number;
        }
      | { readonly state: 'cleaned' };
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
  readonly directory?: string;
  readonly restartRequired?: true;
  readonly storageStartupOperationId?: string;
}

export interface StorageInstancesController {
  execute(command: StorageInstancesCommand): Promise<StorageInstancesResult>;
}
