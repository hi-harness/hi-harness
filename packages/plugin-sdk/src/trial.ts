import { randomBytes, randomUUID } from 'node:crypto';
import { ApplicationError, type PageQuery } from '@hi-harness/contracts';
import type { StorageTransaction, StoredRecord } from '@hi-harness/storage';
import type { PluginHostContext } from './api.js';

type Records = Pick<StorageTransaction, 'get' | 'put' | 'list'>;

/** One instance per development registration and assistant. Never backed by production storage. */
export function createTrialState() {
  const collections = new Map<string, Map<string, StoredRecord<unknown>>>();
  const tokens = new Map<string, string>();
  function secrets(principalId: string): PluginHostContext['secrets'] {
    const key = (ref: string) => JSON.stringify([principalId, ref]);
    return {
      async read(ref) {
        return tokens.get(key(ref)) ?? null;
      },
      async write(ref, value) {
        tokens.set(key(ref), value);
      },
      async delete(ref) {
        tokens.delete(key(ref));
      },
    };
  }
  const records: Records = {
    async get<T>(collection: string, id: string) {
      return structuredClone(
        collections.get(collection)?.get(id) ?? null,
      ) as StoredRecord<T> | null;
    },
    async put(collection, { id, expectedRevision, value }) {
      const rows = collections.get(collection) ?? new Map<string, StoredRecord<unknown>>();
      const revision = rows.get(id)?.revision ?? null;
      if (expectedRevision !== revision)
        throw new ApplicationError('conflict', 'Plugin record revision changed');
      const record = { id, revision: (revision ?? 0) + 1, value };
      rows.set(id, structuredClone(record));
      collections.set(collection, rows);
      return record;
    },
    async list<T>(collection: string, { cursor = '', limit }: PageQuery) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        throw new ApplicationError('invalid_request', 'Invalid page size');
      const rows = collections.get(collection);
      if (!rows) return { items: [] };
      const ids = [...rows.keys()].filter((id) => id > cursor).sort();
      const items = ids
        .slice(0, limit)
        .map((id) => structuredClone(rows.get(id)) as StoredRecord<T>);
      return { items, ...(ids.length > limit && { nextCursor: items.at(-1)!.id }) };
    },
  };
  // Channel operations read and then update a revision in the same callback.
  let pending = Promise.resolve();
  function transaction<T>(operation: (tx: Records) => Promise<T>) {
    const result = pending.then(() => operation(records));
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  return {
    id: 'trial-' + randomUUID(),
    ingressKey: randomBytes(32).toString('base64url'),
    secrets,
    transaction,
    drain: () => pending,
  };
}
export type PluginTrial = ReturnType<typeof createTrialState>;
