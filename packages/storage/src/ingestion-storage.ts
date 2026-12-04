import { createHash } from 'node:crypto';
import {
  ApplicationError,
  type ChannelConnection,
  type ChannelPresentation,
  type ChannelSyncStatus,
  type DecidedEventsBatch,
  type DecisionInput,
  type DecisionRequest,
  type Event,
  type EventDispatch,
  type EventReceipt,
  type EventRecord,
  type EventTarget,
  type JsonValue,
  type Page,
  type PageQuery,
  type RequestContext,
  type Schedule,
} from '@hh/contracts';
import { eventIdFromRequestId } from '@hh/contracts/event-id';
import type {
  EventInboxMetadata,
  StorageService,
  StorageTransaction,
  StoredRecord,
} from './api.js';

export type ChannelBinding = ChannelConnection & { presentation?: ChannelPresentation };
export interface ChannelSyncState {
  active: ChannelSyncStatus[];
  lastFailure?: ChannelSyncStatus;
}

interface RevisionWrite<T> {
  id: string;
  expectedRevision: number | null;
  value: T;
}

interface ReadRows<T> {
  get(id: string): Promise<StoredRecord<T> | null>;
  page(query: PageQuery): Promise<Page<StoredRecord<T>>>;
}

interface WriteRows<T> extends ReadRows<T> {
  put(row: RevisionWrite<T>): Promise<StoredRecord<T>>;
  delete(id: string): Promise<void>;
}

function readRows<T>(tx: StorageTransaction, collection: string): ReadRows<T> {
  return {
    get: (id) => tx.get(collection, id, 'events'),
    page: (query) => tx.list(collection, query, 'events'),
  };
}

function writeRows<T>(tx: StorageTransaction, collection: string): WriteRows<T> {
  return {
    ...readRows<T>(tx, collection),
    put: (row) => tx.put(collection, row, 'events'),
    delete: (id) => tx.delete(collection, id, 'events'),
  };
}

function channelKey(context: RequestContext, connectionId: string, groupId?: string) {
  return JSON.stringify(
    groupId === undefined
      ? [context.principalId, connectionId]
      : [context.principalId, connectionId, groupId],
  );
}

type CheckpointDomain = 'core' | 'events';

export interface ConnectionReadTransaction {
  get(connectionId: string): Promise<StoredRecord<ChannelBinding> | null>;
  list(query: PageQuery): Promise<Page<StoredRecord<ChannelBinding>>>;
  getCheckpoint(
    connectionId: string,
    groupId: string | undefined,
    domain: CheckpointDomain,
  ): Promise<StoredRecord<{ checkpoint: JsonValue }> | null>;
  getPoll(connectionId: string, groupId: string): Promise<StoredRecord<ChannelSyncStatus> | null>;
  getBackground(connectionId: string): Promise<StoredRecord<ChannelSyncState> | null>;
}

export interface ConnectionWriteTransaction extends ConnectionReadTransaction {
  save(binding: ChannelBinding, expectedRevision: number | null): Promise<void>;
  putCheckpoint(
    connectionId: string,
    checkpoint: JsonValue,
    expectedRevision: number | null,
    groupId: string | undefined,
    domain: CheckpointDomain,
  ): Promise<void>;
  savePoll(
    connectionId: string,
    status: ChannelSyncStatus,
    expectedRevision: number | null,
  ): Promise<void>;
  saveBackground(
    connectionId: string,
    status: ChannelSyncState,
    expectedRevision: number | null,
  ): Promise<void>;
}

export interface ConnectionStore {
  read<T>(
    context: RequestContext,
    operation: (tx: ConnectionReadTransaction) => Promise<T>,
  ): Promise<T>;
  write<T>(
    context: RequestContext,
    operation: (tx: ConnectionWriteTransaction) => Promise<T>,
  ): Promise<T>;
}

function connectionReads(
  tx: StorageTransaction,
  context: RequestContext,
  get: StorageTransaction['get'] = tx.get.bind(tx),
): ConnectionReadTransaction {
  return {
    get: (id) => get('connections', channelKey(context, id), 'core'),
    async list(query) {
      const page = await tx.list<ChannelBinding>('connections', query, 'core');
      return {
        ...page,
        items: page.items.filter(({ id, value }) => id === channelKey(context, value.connectionId)),
      };
    },
    getCheckpoint: (id, group, domain) =>
      get('channel_checkpoints', channelKey(context, id, group), domain),
    getPoll: (id, group) => get('channel_sync', channelKey(context, id, group), 'core'),
    getBackground: (id) => get('channel_sync_background', channelKey(context, id), 'core'),
  };
}

async function putCheckpoint(
  tx: StorageTransaction,
  id: string,
  checkpoint: JsonValue,
  expectedRevision: number | null,
  domain: CheckpointDomain,
) {
  await tx.put('channel_checkpoints', { id, expectedRevision, value: { checkpoint } }, domain);
}

export function createConnectionStore(
  storage: Pick<StorageService, 'transaction'>,
): ConnectionStore {
  return {
    read: (context, operation) =>
      storage.transaction(context, (tx) => operation(connectionReads(tx, context))),
    write: (context, operation) =>
      storage.transaction(context, (tx) =>
        operation({
          ...connectionReads(tx, context, tx.getForUpdate?.bind(tx) ?? tx.get.bind(tx)),
          async save(value, expectedRevision) {
            await tx.put(
              'connections',
              {
                id: channelKey(context, value.connectionId),
                expectedRevision,
                value,
              },
              'core',
            );
          },
          putCheckpoint: (id, value, revision, group, domain) =>
            putCheckpoint(tx, channelKey(context, id, group), value, revision, domain),
          async savePoll(id, value, expectedRevision) {
            await tx.put(
              'channel_sync',
              {
                id: channelKey(context, id, value.groupId),
                expectedRevision,
                value,
              },
              'core',
            );
          },
          async saveBackground(id, value, expectedRevision) {
            await tx.put(
              'channel_sync_background',
              {
                id: channelKey(context, id),
                expectedRevision,
                value,
              },
              'core',
            );
          },
        }),
      ),
  };
}

/** Immutable evidence retained after downstream acknowledgement. */
export interface EventBatch {
  dispatch?: EventDispatch;
  evaluatedAt?: string;
  input: DecisionInput | null;
  result: DecidedEventsBatch | null;
}

/** A target's durable handoff, including the original summary and IDs for retry. */
export interface EventDelivery {
  createdAt?: string;
  deliveryId: string;
  parentBatchId: string;
  dispatchBatchId?: string;
  target: EventTarget;
  summary: string;
  batch: DecidedEventsBatch;
}

export interface IngressEntry {
  claim?: { id: string; expiresAt: number; revision: number | null };
  memoryOnly?: boolean;
  eventId: string;
  state: 'new' | 'pending';
  targets?: EventTarget[];
}

export interface DeliveryEntry {
  delivery: EventDelivery;
  eventIds: string[];
  state: 'queued' | 'pending';
}

export interface SourceAdvancement {
  eventId: string;
  targets: EventTarget[];
  decidedAt: string;
}

export interface ReceiveCheckpoint {
  connectionId: string;
  groupId?: string;
  expectedRevision: number | null;
  value: JsonValue;
  /** Frozen publications use this identifier when retrying an uncertain acknowledgement. */
  batchId?: string;
  signal?: AbortSignal;
}

type EventQueries = Pick<
  StorageTransaction,
  'eventInboxTargets' | 'eventInboxPage' | 'eventDeliveryPage' | 'eventOutstanding' | 'searchEvents'
>;

export interface EventReadTransaction extends EventQueries {
  readonly events: ReadRows<EventRecord>;
  readonly queue: ReadRows<IngressEntry>;
  readonly batches: ReadRows<EventBatch>;
  readonly requests: ReadRows<DecisionRequest>;
  readonly inbox: ReadRows<EventInboxMetadata>;
  readonly deliveries: ReadRows<EventDelivery>;
  readonly deliveryQueue: ReadRows<DeliveryEntry>;
  readonly sourceProgress: ReadRows<SourceAdvancement>;
}

export interface EventWriteTransaction extends EventReadTransaction {
  readonly events: WriteRows<EventRecord>;
  readonly queue: WriteRows<IngressEntry>;
  readonly batches: WriteRows<EventBatch>;
  readonly requests: WriteRows<DecisionRequest>;
  readonly inbox: WriteRows<EventInboxMetadata>;
  readonly deliveries: WriteRows<EventDelivery>;
  readonly deliveryQueue: WriteRows<DeliveryEntry>;
  readonly sourceProgress: WriteRows<SourceAdvancement>;
}

type OnPersist = (tx: StorageTransaction, record: EventRecord) => Promise<void> | void;
export interface EventStore {
  read<T>(
    context: RequestContext,
    operation: (events: EventReadTransaction, shared: StorageTransaction) => Promise<T>,
  ): Promise<T>;
  write<T>(
    context: RequestContext,
    operation: (events: EventWriteTransaction, shared: StorageTransaction) => Promise<T>,
  ): Promise<T>;
  persistBatch(
    context: RequestContext,
    events: readonly Event[],
    checkpoint?: ReceiveCheckpoint,
    onPersist?: OnPersist,
  ): Promise<readonly EventReceipt[]>;
}

function eventQueries(tx: StorageTransaction): EventQueries {
  return {
    eventInboxTargets: (query) => tx.eventInboxTargets(query),
    eventInboxPage: (query) => tx.eventInboxPage(query),
    eventDeliveryPage: (query) => tx.eventDeliveryPage(query),
    eventOutstanding: (eventId) => tx.eventOutstanding(eventId),
    searchEvents: (query) => tx.searchEvents(query),
  };
}

function eventReads(tx: StorageTransaction): EventReadTransaction {
  return {
    ...eventQueries(tx),
    events: readRows(tx, 'events'),
    queue: readRows(tx, 'event_queue'),
    batches: readRows(tx, 'event_batches'),
    requests: readRows(tx, 'event_requests'),
    inbox: readRows(tx, 'event_inbox'),
    deliveries: readRows(tx, 'event_deliveries'),
    deliveryQueue: readRows(tx, 'event_delivery_queue'),
    sourceProgress: readRows(tx, 'event_source_progress'),
  };
}

function eventWrites(tx: StorageTransaction): EventWriteTransaction {
  return {
    ...eventQueries(tx),
    events: writeRows(tx, 'events'),
    queue: writeRows(tx, 'event_queue'),
    batches: writeRows(tx, 'event_batches'),
    requests: writeRows(tx, 'event_requests'),
    inbox: writeRows(tx, 'event_inbox'),
    deliveries: writeRows(tx, 'event_deliveries'),
    deliveryQueue: writeRows(tx, 'event_delivery_queue'),
    sourceProgress: writeRows(tx, 'event_source_progress'),
  };
}

interface PublishedBatch {
  fingerprint: string;
  receipts: EventReceipt[];
}

function batchFingerprint(events: readonly Event[], checkpoint: ReceiveCheckpoint) {
  return createHash('sha256')
    .update(
      JSON.stringify([events, checkpoint.expectedRevision, checkpoint.value], (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, value[key]]),
            )
          : value,
      ),
    )
    .digest('hex');
}

export function createEventStore(storage: Pick<StorageService, 'transaction'>): EventStore {
  return {
    read: (context, operation) =>
      storage.transaction(context, (tx) => operation(eventReads(tx), tx)),
    write: (context, operation) =>
      storage.transaction(context, (tx) => operation(eventWrites(tx), tx)),
    async persistBatch(context, events, checkpoint, onPersist) {
      if (checkpoint && events.length && !checkpoint.batchId)
        throw new ApplicationError(
          'invalid_request',
          'Publishing with a checkpoint requires a batch ID',
        );
      checkpoint?.signal?.throwIfAborted();
      return storage.transaction(context, async (tx) => {
        checkpoint?.signal?.throwIfAborted();
        const recordId =
          checkpoint && channelKey(context, checkpoint.connectionId, checkpoint.groupId);
        const batchId = checkpoint?.batchId && JSON.stringify([recordId, checkpoint.batchId]);
        const fingerprint = batchId ? batchFingerprint(events, checkpoint!) : undefined;
        if (batchId) {
          const prior = await tx.get<PublishedBatch>('channel_event_batches', batchId, 'events');
          if (prior) {
            if (prior.value.fingerprint !== fingerprint)
              throw new ApplicationError('conflict', 'Published batch content changed');
            return prior.value.receipts;
          }
        }
        if (checkpoint && recordId) {
          const current = await tx.get('channel_checkpoints', recordId, 'events');
          if ((current?.revision ?? null) !== checkpoint.expectedRevision)
            throw new ApplicationError('conflict', 'Channel checkpoint revision changed');
        }
        const rows = eventWrites(tx);
        const receipts: EventReceipt[] = [];
        for (const event of events) {
          const eventId = eventIdFromRequestId(event.request_id);
          const current = await rows.events.get(eventId);
          if (current) {
            if (current.value.evaluation && !('batchId' in current.value.evaluation))
              throw new Error('event_data_migration_required');
            receipts.push({ eventId, status: 'duplicate' });
            continue;
          }
          const record: EventRecord = {
            eventId,
            received: { event, receive_timestamp: new Date().toISOString() },
            evaluation: null,
          };
          await rows.events.put({ id: eventId, expectedRevision: null, value: record });
          await rows.queue.put({
            id: eventId,
            expectedRevision: null,
            value: { eventId, state: 'new' },
          });
          await onPersist?.(tx, record);
          receipts.push({ eventId, status: 'persisted' });
        }
        if (checkpoint && recordId)
          await putCheckpoint(
            tx,
            recordId,
            checkpoint.value,
            checkpoint.expectedRevision,
            'events',
          );
        if (batchId && fingerprint)
          await tx.put<PublishedBatch>(
            'channel_event_batches',
            {
              id: batchId,
              expectedRevision: null,
              value: { fingerprint, receipts },
            },
            'events',
          );
        checkpoint?.signal?.throwIfAborted();
        return receipts;
      });
    },
  };
}

type JobQuery = Omit<Parameters<StorageTransaction['listSchedules']>[0], 'ownerPrincipalId'>;

export interface JobReadTransaction<Row> {
  get(id: string): Promise<StoredRecord<Row> | null>;
  list(query: JobQuery): Promise<Page<StoredRecord<Row>>>;
  listTiming(query: JobQuery): ReturnType<StorageTransaction['listScheduleTiming']>;
}

export interface JobWriteTransaction<Row> extends JobReadTransaction<Row> {
  put(row: RevisionWrite<Row>): Promise<StoredRecord<Row>>;
}

export interface JobStore<Row> {
  read<T>(
    context: RequestContext,
    operation: (tx: JobReadTransaction<Row>) => Promise<T>,
  ): Promise<T>;
  write<T>(
    context: RequestContext,
    operation: (tx: JobWriteTransaction<Row>) => Promise<T>,
  ): Promise<T>;
}

function jobReads<Row extends Pick<Schedule, 'ownerPrincipalId'>>(
  tx: StorageTransaction,
  context: RequestContext,
): JobReadTransaction<Row> {
  return {
    async get(id) {
      const row = await tx.get<Row>('schedules', id, 'core');
      return row?.value.ownerPrincipalId === context.principalId ? row : null;
    },
    list: (query) => tx.listSchedules<Row>({ ...query, ownerPrincipalId: context.principalId }),
    listTiming: (query) =>
      tx.listScheduleTiming({ ...query, ownerPrincipalId: context.principalId }),
  };
}

export function createJobStore<Row extends Pick<Schedule, 'ownerPrincipalId'>>(
  storage: Pick<StorageService, 'transaction'>,
): JobStore<Row> {
  return {
    read: (context, operation) =>
      storage.transaction(context, (tx) => operation(jobReads<Row>(tx, context))),
    write: (context, operation) =>
      storage.transaction(context, (tx) =>
        operation({
          ...jobReads<Row>(tx, context),
          put(row) {
            if (row.value.ownerPrincipalId !== context.principalId)
              throw new ApplicationError('forbidden', 'Schedule belongs to another principal');
            return tx.put('schedules', row, 'core');
          },
        }),
      ),
  };
}

export interface IngestionStorage<JobRow> {
  readonly connections: ConnectionStore;
  readonly events: EventStore;
  readonly jobs: JobStore<JobRow>;
}
