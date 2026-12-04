import {
  ApplicationError,
  type ContextPack,
  type ConversationBinding,
  type ConversationRun,
  type ConversationRunDetail,
  type ConversationView,
  type MessageView,
  type Page,
  type PageQuery,
  type RequestContext,
} from '@hh/contracts';
import type {
  GoalProgressStore,
  GoalStore,
  StorageService,
  StorageTransaction,
  StoredRecord,
  TaskStore,
} from './api.js';

const chatCollections = [
  'agent-inactive-runtime-permissions',
  'agent-runtime-selection',
  'artifact-calls',
  'conversation-artifacts',
  'conversation-bindings',
  'conversation-budget-feedback',
  'conversation-changes',
  'conversation-control',
  'conversation-creations',
  'conversation-deliveries',
  'conversation-external',
  'conversation-messages',
  'conversation-model-upgrades',
  'conversation-record-sequence',
  'conversation-reply-fallbacks',
  'conversation-run-details',
  'conversation-run-index',
  'conversation-runs',
  'conversation-runtime-selection',
  'conversation-runtime-sessions',
  'conversation-steering',
  'conversation-usage-outbox',
  'conversation-views',
  'conversation-work',
  'conversation-work-requests',
  'debug_execution_v1',
  'goal-runtime-model',
  'sidechat-folders',
] as const;
type ChatCollection = (typeof chatCollections)[number];
const allowedCollections = new Set<string>(chatCollections);

function chatCollection(collection: ChatCollection): ChatCollection {
  if (!allowedCollections.has(collection))
    throw new ApplicationError('forbidden', 'Collection is outside conversation storage');
  return collection;
}

export interface NativeConversationRunLedger {
  principalId: string;
  requestHash: string;
  binding: ConversationBinding;
  items: Record<string, string>;
  followupDraftIds?: readonly string[];
  backgroundBudgetStage?: ContextPack['backgroundBudgetStage'];
}

export interface PendingConversationUsage {
  runId: string;
  principalId: string;
  sequence: number;
  conversation?: Pick<ConversationView, 'conversationId' | 'purpose' | 'title'>;
}

const usageOutbox = 'conversation-usage-outbox';

export interface ChatReadTransaction
  extends Pick<StorageTransaction, 'conversationRows' | 'lastConversationMessageSeq'> {
  get<T>(collection: ChatCollection, id: string): Promise<StoredRecord<T> | null>;
  getMany<T>(collection: ChatCollection, ids: readonly string[]): Promise<StoredRecord<T>[]>;
  list<T>(collection: ChatCollection, query: PageQuery): Promise<Page<StoredRecord<T>>>;
  pageMessages(
    conversationId: string,
    query: { afterSeq?: number; limit: number },
  ): Promise<Page<MessageView>>;
  runDetail(runId: string): Promise<StoredRecord<ConversationRunDetail> | null>;
  runBodies(runIds: readonly string[]): Promise<StoredRecord<ConversationRun>[]>;
  runDetails(runIds: readonly string[]): Promise<StoredRecord<ConversationRunDetail>[]>;
  pendingRunUsage(query: PageQuery): Promise<Page<StoredRecord<PendingConversationUsage>>>;
}

export interface ChatWriteTransaction extends ChatReadTransaction {
  getForUpdate<T>(collection: ChatCollection, id: string): Promise<StoredRecord<T> | null>;
  put<T>(
    collection: ChatCollection,
    input: { id: string; expectedRevision: number | null; value: T },
  ): Promise<StoredRecord<T>>;
  delete(collection: ChatCollection, id: string): Promise<void>;
  saveNativeRun(
    runId: string,
    ledger: NativeConversationRunLedger,
    detail: ConversationRunDetail,
    expectedLedgerRevision: number | null,
    usageSequence?: number,
  ): Promise<void>;
  mergeRunDetail(detail: ConversationRunDetail): Promise<void>;
  acknowledgeRunUsage(runId: string, sequence: number, revision: number): Promise<boolean>;
}

export interface ChatStore {
  read<T>(context: RequestContext, operation: (tx: ChatReadTransaction) => Promise<T>): Promise<T>;
  write<T>(
    context: RequestContext,
    operation: (tx: ChatWriteTransaction) => Promise<T>,
  ): Promise<T>;
  readHistory?: NonNullable<StorageService['readHistory']>;
}

export interface ConversationsStorage {
  readonly chats: ChatStore;
  readonly goals: GoalStore;
  readonly tasks: TaskStore;
  readonly progress: GoalProgressStore;
}

function requireRuns<T>(rows: StoredRecord<T>[], expected: number): StoredRecord<T>[] {
  if (rows.length !== expected)
    throw new ApplicationError('unavailable', 'Conversation run detail is missing');
  return rows;
}

export function validateMessagePagination({
  afterSeq,
  limit,
}: {
  afterSeq?: number;
  limit: number;
}) {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 200 ||
    !Number.isSafeInteger(afterSeq ?? 0) ||
    (afterSeq ?? 0) < 0
  )
    throw new ApplicationError('invalid_request', 'Invalid history pagination');
}

function readTransaction(tx: StorageTransaction): ChatReadTransaction {
  return {
    get: (collection, id) => tx.get(chatCollection(collection), id, 'conversations'),
    getMany: (collection, ids) => tx.getMany(chatCollection(collection), ids, 'conversations'),
    list: (collection, query) => tx.list(chatCollection(collection), query, 'conversations'),
    conversationRows: (query) => tx.conversationRows(query),
    lastConversationMessageSeq: (conversationId) => tx.lastConversationMessageSeq(conversationId),
    async pageMessages(conversationId, query) {
      validateMessagePagination(query);
      const { afterSeq, limit } = query;
      const rows = await tx.conversationRows<MessageView>({
        kind: 'messages',
        conversationId,
        afterSeq: afterSeq ?? 0,
        limit: limit + 1,
      });
      const items = rows.slice(0, limit).map((row) => row.value);
      return {
        items,
        ...(rows.length > items.length ? { nextCursor: String(items.at(-1)!.seq) } : {}),
      };
    },
    runDetail: (runId) => tx.get('conversation-run-details', runId, 'conversations'),
    runBodies: async (runIds) => requireRuns(await tx.getConversationRuns(runIds), runIds.length),
    runDetails: async (runIds) =>
      requireRuns(
        await tx.getMany('conversation-run-details', runIds, 'conversations'),
        runIds.length,
      ),
    pendingRunUsage: (query) => tx.list(usageOutbox, query, 'conversations'),
  };
}

function writeTransaction(tx: StorageTransaction): ChatWriteTransaction {
  const readable = readTransaction(tx);
  function getForUpdate<T>(collection: ChatCollection, id: string) {
    const name = chatCollection(collection);
    return tx.getForUpdate?.<T>(name, id, 'conversations') ?? tx.get<T>(name, id, 'conversations');
  }
  async function mergeRunDetail(detail: ConversationRunDetail) {
    const current = await getForUpdate<ConversationRunDetail>(
      'conversation-run-details',
      detail.run.runId,
    );
    // A reconciliation result prepared before later live events cannot roll back the Run.
    if (current && current.value.events.length > detail.events.length) return;
    await tx.put(
      'conversation-run-details',
      {
        id: detail.run.runId,
        expectedRevision: current?.revision ?? null,
        value: detail,
      },
      'conversations',
    );
  }
  return {
    ...readable,
    getForUpdate,
    put: (collection, input) => tx.put(chatCollection(collection), input, 'conversations'),
    delete: (collection, id) => tx.delete(chatCollection(collection), id, 'conversations'),
    mergeRunDetail,
    async saveNativeRun(runId, ledger, detail, expectedLedgerRevision, usageSequence) {
      if (runId !== detail.run.runId)
        throw new ApplicationError('conflict', 'Conversation run identity changed');
      // Keep creation and update hook ordering while committing both rows together.
      if (expectedLedgerRevision !== null) await mergeRunDetail(detail);
      await tx.put(
        'conversation-runs',
        {
          id: runId,
          expectedRevision: expectedLedgerRevision,
          value: ledger,
        },
        'conversations',
      );
      if (expectedLedgerRevision === null) await mergeRunDetail(detail);
      if (usageSequence === undefined) return;
      const pending = await tx.get<PendingConversationUsage>(usageOutbox, runId, 'conversations');
      if (!pending || usageSequence > pending.value.sequence) {
        const view = await readable.get<ConversationView>(
          'conversation-views',
          detail.run.conversationId,
        );
        const conversation = view
          ? {
              conversationId: view.value.conversationId,
              title: view.value.title,
              ...(view.value.purpose === undefined ? {} : { purpose: view.value.purpose }),
            }
          : pending?.value.conversation;
        await tx.put(
          usageOutbox,
          {
            id: runId,
            expectedRevision: pending?.revision ?? null,
            value: {
              runId,
              principalId: ledger.principalId,
              sequence: usageSequence,
              ...(conversation === undefined ? {} : { conversation }),
            },
          },
          'conversations',
        );
      }
    },
    async acknowledgeRunUsage(runId, sequence, revision) {
      const pending = await getForUpdate<PendingConversationUsage>(usageOutbox, runId);
      if (!pending || pending.revision !== revision || pending.value.sequence !== sequence)
        return false;
      await tx.delete(usageOutbox, runId, 'conversations');
      return true;
    },
  };
}

/** Use the routed transaction, including any storage interceptors already applied to it. */
export function createChatStore(
  storage: Pick<StorageService, 'transaction' | 'readHistory'>,
): ChatStore {
  return {
    read: (context, operation) =>
      storage.transaction(context, (tx) => operation(readTransaction(tx))),
    write: (context, operation) =>
      storage.transaction(context, (tx) => operation(writeTransaction(tx))),
    ...(storage.readHistory ? { readHistory: storage.readHistory.bind(storage) } : {}),
  };
}
