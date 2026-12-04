import type {
  PreparedStorageWrite,
  StorageSynchronousMutation,
  StorageSynchronousWrites,
} from '@hh/storage/backend';

type Decision = 'commit' | 'rollback' | 'closed';

/** Hold one peer's connection queue until the source commits or abandons the write. */
export function stageSynchronousWrite(
  enqueue: (operation: () => Promise<void>) => Promise<void>,
  prepare: () => {
    commit(): void;
    rollback(): void;
  },
) {
  let decide!: (action: Decision) => void;
  const decision = new Promise<Decision>((resolve) => {
    decide = resolve;
  });
  let acknowledge!: () => void;
  const acknowledged = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  let selected: Decision | undefined;
  const completed = enqueue(async () => {
    if (selected === 'closed') throw new Error('storage_closed');
    const staged = prepare();
    acknowledge();
    const action = await decision;
    if (action === 'commit') {
      staged.commit();
    } else {
      staged.rollback();
      if (action === 'closed') throw new Error('storage_closed');
    }
  });
  function select(action: Decision) {
    if (selected === undefined) {
      selected = action;
      decide(action);
    }
  }
  function finish(action: Decision) {
    if (selected && selected !== action && selected !== 'closed')
      return Promise.reject(new Error('storage_synchronous_write_finalized'));
    select(action);
    return completed;
  }
  return {
    ready: Promise.race([acknowledged, completed]).then(
      (): PreparedStorageWrite => ({
        commit: () => finish('commit'),
        rollback: () => finish('rollback'),
      }),
    ),
    completed,
    cancel: () => select('closed'),
  };
}

export async function settleSynchronousWrites(
  writes: readonly PreparedStorageWrite[],
  action: 'commit' | 'rollback',
): Promise<void> {
  const results = await Promise.allSettled(writes.map(async (write) => write[action]()));
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (errors.length) throw new AggregateError(errors, 'storage_synchronous_' + action + '_failed');
}

export function prepareSynchronousWrites(
  targets: readonly StorageSynchronousWrites[],
  mutation: StorageSynchronousMutation,
): Promise<PreparedStorageWrite[]> {
  return prepareSynchronousOperations(
    mutation.operationId,
    targets.map((target) => () => target.prepare(mutation)),
  );
}

export async function prepareSynchronousOperations(
  operationId: string,
  prepare: readonly (() => Promise<PreparedStorageWrite>)[],
): Promise<PreparedStorageWrite[]> {
  const results = await Promise.allSettled(prepare.map(async (operation) => operation()));
  const writes = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (errors.length) {
    try {
      await settleSynchronousWrites(writes, 'rollback');
    } catch (error) {
      errors.push(error);
    }
    throw new AggregateError(errors, 'storage_synchronous_prepare_failed', {
      cause: { operationId },
    });
  }
  return writes;
}
