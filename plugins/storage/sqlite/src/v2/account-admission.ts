import { AsyncLocalStorage } from 'node:async_hooks';
import type { DataScope } from '@hh/contracts';

type Account = Pick<DataScope, 'tenantId' | 'accountId'>;
type Gate = {
  active: number;
  blocked?: Promise<void>;
  drained?: () => void;
};

const key = ({ tenantId, accountId }: Account) => JSON.stringify([tenantId, accountId]);

function signal() {
  let resolve!: () => void;
  const done = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { done, resolve };
}

/** Exclusive guest transfer waits for scoped storage work before checking account emptiness. */
export function createAccountAdmission() {
  const accounts = new Map<string, Gate>();
  const held = new AsyncLocalStorage<ReadonlyMap<string, { active: boolean }>>();
  let claims = Promise.resolve();
  function gate(account: Account) {
    const id = key(account);
    let entry = accounts.get(id);
    if (!entry) {
      entry = { active: 0 };
      accounts.set(id, entry);
    }
    return { id, entry };
  }
  function release(id: string, entry: Gate) {
    if (entry.active) return;
    entry.drained?.();
    if (!entry.blocked) accounts.delete(id);
  }
  return {
    async run<T>(account: Account, operation: () => Promise<T>): Promise<T> {
      const previous = held.getStore();
      if (previous?.get(key(account))?.active) return operation();
      let { id, entry } = gate(account);
      while (entry.blocked) {
        await entry.blocked;
        ({ id, entry } = gate(account));
      }
      entry.active++;
      const marker = { active: true };
      try {
        return await held.run(new Map([...(previous ?? []), [id, marker]]), operation);
      } finally {
        marker.active = false;
        entry.active--;
        release(id, entry);
      }
    },
    exclusive<T>(selected: readonly Account[], operation: () => Promise<T>): Promise<T> {
      const work = claims.then(async () => {
        const unique = [...new Map(selected.map((account) => [key(account), account])).values()];
        const gates = unique.map(gate);
        const unblock = signal();
        try {
          await Promise.all(
            gates.map(({ entry }) => {
              entry.blocked = unblock.done;
              if (!entry.active) return;
              const drained = signal();
              entry.drained = drained.resolve;
              return drained.done;
            }),
          );
          return await operation();
        } finally {
          for (const { id, entry } of gates) {
            delete entry.drained;
            delete entry.blocked;
            release(id, entry);
          }
          unblock.resolve();
        }
      });
      claims = work.then(
        () => {},
        () => {},
      );
      return work;
    },
  };
}
