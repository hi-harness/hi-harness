import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ApplicationError,
  dataScopeKey,
  type RequestContext,
  type RuntimeModelPolicy,
  type SaveRuntimeModelPolicy,
} from '@hi-harness/contracts';
import type { StorageService, StorageTransaction } from '@hi-harness/storage';

const collection = 'runtime-model-policies';
const schema = z.strictObject({
  profileId: z.string().min(1).max(256),
  expectedRevision: z.int().nonnegative().nullable(),
  mode: z.enum(['coexist', 'native-only']),
});

export function createModelPolicies(
  storage: StorageService | undefined,
  locked: (context: RequestContext, id: string) => boolean,
  changed: (context: RequestContext, id: string) => Promise<void>,
) {
  const key = (context: RequestContext, id: string) =>
    JSON.stringify([dataScopeKey(context.scope), context.principalId, id]);
  const recordId = (context: RequestContext, id: string) =>
    createHash('sha256').update(key(context, id)).digest('hex');
  const generations = new Map<string, number>();
  const generation = (context: RequestContext, id: string) =>
    generations.get(key(context, id)) ?? 0;
  async function resolve(
    context: RequestContext,
    profileId: string,
    tx?: StorageTransaction,
  ): Promise<RuntimeModelPolicy> {
    const lockedByHost = locked(context, profileId);
    const read = (transaction: StorageTransaction) =>
      transaction.get<Pick<RuntimeModelPolicy, 'mode'>>(collection, recordId(context, profileId));
    const row = tx ? await read(tx) : await storage?.transaction(context, read);
    return {
      profileId,
      revision: row?.revision ?? 0,
      mode: lockedByHost ? 'native-only' : (row?.value.mode ?? 'coexist'),
      lockedByHost,
    };
  }
  async function save(
    context: RequestContext,
    input: SaveRuntimeModelPolicy,
  ): Promise<RuntimeModelPolicy> {
    const parsed = schema.safeParse(input);
    if (!parsed.success)
      throw new ApplicationError('invalid_request', 'Invalid runtime model policy');
    const { profileId, mode, expectedRevision } = parsed.data;
    if (locked(context, profileId))
      throw new ApplicationError('forbidden', 'Runtime model policy is locked by the host');
    if (!storage) throw new ApplicationError('unavailable', 'Runtime policy storage unavailable');
    const id = recordId(context, profileId);
    const row = await storage.transaction(context, async (tx) => {
      const current = await tx.get(collection, id);
      if ((current?.revision ?? 0) !== (expectedRevision ?? 0))
        throw new ApplicationError('conflict', 'Runtime model policy changed');
      return tx.put(collection, {
        id,
        expectedRevision: current?.revision ?? null,
        value: { mode, profileId, principalId: context.principalId },
      });
    });
    generations.set(key(context, profileId), generation(context, profileId) + 1);
    await changed(context, profileId);
    return { profileId, mode, revision: row.revision, lockedByHost: false };
  }
  return { resolve, save, generation };
}
