import {
  ApplicationError,
  type EventRecord,
  type Page,
  type PageQuery,
  type RequestContext,
} from '@hh/contracts';
import type { StorageService, StorageTransaction, StoredRecord } from './api.js';

const generationCollections = [
  'memory-batches',
  'memory-documents',
  'memory-recall-pending',
  'memory-sources',
  'memory-state',
  'memory-wiki-pending',
] as const;

type GenerationCollection = (typeof generationCollections)[number];
const allowed = new Set<string>(generationCollections);

function generationCollection(collection: GenerationCollection): GenerationCollection {
  if (!allowed.has(collection))
    throw new ApplicationError('forbidden', 'Collection is outside memory generation storage');
  return collection;
}

export interface MemoryGenerationReadTransaction extends Pick<StorageTransaction, 'wikiPage'> {
  get<T>(collection: GenerationCollection, id: string): Promise<StoredRecord<T> | null>;
  list<T>(collection: GenerationCollection, query: PageQuery): Promise<Page<StoredRecord<T>>>;
}

export interface MemoryGenerationWriteTransaction extends MemoryGenerationReadTransaction {
  put<T>(
    collection: GenerationCollection,
    input: { id: string; expectedRevision: number | null; value: T },
  ): Promise<StoredRecord<T>>;
  delete(collection: GenerationCollection, id: string): Promise<void>;
}

function generationRead(tx: StorageTransaction): MemoryGenerationReadTransaction {
  return {
    get: (collection, id) => tx.get(generationCollection(collection), id, 'memory'),
    list: (collection, query) => tx.list(generationCollection(collection), query, 'memory'),
    ...(tx.wikiPage ? { wikiPage: tx.wikiPage.bind(tx) } : {}),
  };
}

function generationTransaction(tx: StorageTransaction): MemoryGenerationWriteTransaction {
  return {
    ...generationRead(tx),
    put: (collection, input) => tx.put(generationCollection(collection), input, 'memory'),
    delete: (collection, id) => tx.delete(generationCollection(collection), id, 'memory'),
  };
}

export function createMemoryGenerationStore(storage: Pick<StorageService, 'transaction'>) {
  return {
    read<T>(
      context: RequestContext,
      operation: (tx: MemoryGenerationReadTransaction) => Promise<T>,
    ): Promise<T> {
      return storage.transaction(context, (tx) => operation(generationRead(tx)));
    },
    write<T>(
      context: RequestContext,
      operation: (tx: MemoryGenerationWriteTransaction) => Promise<T>,
    ): Promise<T> {
      return storage.transaction(context, (tx) => operation(generationTransaction(tx)));
    },
    hasGenerated(context: RequestContext, batchId: string): Promise<boolean> {
      return storage.transaction(context, async (tx) =>
        Boolean(await tx.get('memory-batches', batchId, 'memory')),
      );
    },
    commitGenerated<T>(
      context: RequestContext,
      batchId: string,
      apply: (tx: MemoryGenerationWriteTransaction) => Promise<{ receipt: unknown; result: T }>,
    ): Promise<T | null> {
      return storage.transaction(context, async (tx) => {
        if (await tx.get('memory-batches', batchId, 'memory')) return null;
        const { receipt, result } = await apply(generationTransaction(tx));
        await tx.put(
          'memory-batches',
          { id: batchId, expectedRevision: null, value: receipt },
          'memory',
        );
        return result;
      });
    },
  };
}

export type PendingMemoryEvent = Pick<EventRecord, 'eventId' | 'received'> & {
  /** Keep retry membership fixed so the generator can recognize a committed batch. */
  batch?: { id: string; retryAt: number };
};

export function memoryProcessingTransaction<Progress>(tx: StorageTransaction) {
  const progress = 'memory-processing';
  const queue = 'memory-event-queue';
  return {
    progress: () => tx.get<Progress>(progress, 'current', 'memory'),
    saveProgress: (value: Progress, expectedRevision: number | null) =>
      tx.put(progress, { id: 'current', expectedRevision, value }, 'memory'),
    pending: (query: PageQuery) => tx.list<PendingMemoryEvent>(queue, query, 'events'),
    event: (id: string) => tx.get<EventRecord>('events', id, 'events'),
    async admit(record: EventRecord) {
      if (await tx.get('memory-event-admissions', record.eventId, 'events')) return false;
      await tx.put(
        'memory-event-admissions',
        {
          id: record.eventId,
          expectedRevision: null,
          value: true,
        },
        'events',
      );
      if (await tx.get(queue, record.eventId, 'events')) return false;
      await tx.put<PendingMemoryEvent>(
        queue,
        {
          id: record.eventId,
          expectedRevision: null,
          value: { eventId: record.eventId, received: record.received },
        },
        'events',
      );
      return true;
    },
    async reserve(
      records: readonly StoredRecord<PendingMemoryEvent>[],
      batch: NonNullable<PendingMemoryEvent['batch']>,
    ) {
      const reserved: StoredRecord<PendingMemoryEvent>[] = [];
      for (const record of records)
        reserved.push(
          await tx.put(
            queue,
            {
              id: record.id,
              expectedRevision: record.revision,
              value: { ...record.value, batch },
            },
            'events',
          ),
        );
      return reserved;
    },
    async acknowledge(records: readonly StoredRecord<PendingMemoryEvent>[]): Promise<number> {
      for (const record of records) {
        const current = await tx.get<PendingMemoryEvent>(queue, record.id, 'events');
        if (
          current?.revision !== record.revision ||
          current.value.batch?.id !== record.value.batch?.id
        )
          return 0;
      }
      for (const { id } of records) await tx.delete(queue, id, 'events');
      return records.length;
    },
  };
}

export function createMemoryProcessingStore<Progress>(
  storage: Pick<StorageService, 'transaction'>,
) {
  return {
    transaction<T>(
      context: RequestContext,
      operation: (tx: ReturnType<typeof memoryProcessingTransaction<Progress>>) => Promise<T>,
    ): Promise<T> {
      return storage.transaction(context, (tx) =>
        operation(memoryProcessingTransaction<Progress>(tx)),
      );
    },
  };
}
