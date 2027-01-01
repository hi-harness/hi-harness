import {
  ApplicationError,
  type MessageView,
  type SidechatHandoff,
  type RequestContext,
  type TurnView,
} from '@hi-harness/contracts';
import type { SidechatDispatch } from './api.js';
import type { StorageService, StorageTransaction } from '@hi-harness/storage';
import type { ConversationRows, Work } from './conversation-rows.js';

/** One record per sidechat dispatched from Main Chat, keyed by the sidechat's conversation ID. */
export const sidechatHandoffCollection = 'conversation-sidechat-handoffs';

// Only outstanding deliveries need to be read on restart.
const pendingCollection = 'conversation-sidechat-pending';
type Pending = SidechatDispatch & Pick<RequestContext, 'principalId' | 'delegationRef'>;

export async function recordSidechatDispatch(
  state: ConversationRows,
  context: RequestContext,
  { conversationId, turnId }: TurnView,
  dispatch: true | SidechatDispatch,
) {
  await state.insert(sidechatHandoffCollection, conversationId, { turnId });
  if (dispatch === true) return;
  await state.tx.put<Pending>(pendingCollection, {
    id: conversationId,
    expectedRevision: null,
    value: {
      title: dispatch.title,
      harness: dispatch.harness,
      principalId: context.principalId,
      ...(context.delegationRef !== undefined && { delegationRef: context.delegationRef }),
    },
  });
}

export async function* pendingSidechatDispatches(storage: StorageService, context: RequestContext) {
  let cursor: string | undefined;
  do {
    const page = await storage.transaction(context, (tx) =>
      tx.list<Pending>(pendingCollection, { limit: 100, ...(cursor && { cursor }) }),
    );
    for (const { id, value } of page.items) {
      if (
        value.principalId === context.principalId &&
        value.delegationRef === context.delegationRef
      )
        yield { conversationId: id, title: value.title, harness: value.harness };
    }
    cursor = page.nextCursor;
  } while (cursor);
}

export interface SidechatHandoffRecord {
  /** Stable identity for delivery deduplication and Main Chat citations. */
  turnId: string;
  /** Only the queue that creates a trusted continuation may advance the result source. */
  continuationTurnId?: string;
  /** A newer request was already in the queue before the continuation was added. */
  hasFollowup?: true;
  /** Set together, in the transaction that saves the result message in Main Chat. */
  received?: { mainConversationId: string; messageId: string; at: string };
  /** The first Main Chat output that reported this exact result. */
  reported?: { messageId: string; at: string };
}

const prefix = 'sidechat-result:';
/** Names one finished turn. Used as the result message's client ID and as its evidence reference. */
export const sidechatResultRef = (turnId: string) => prefix + turnId;

export function sidechatHandoffView(record: SidechatHandoffRecord): SidechatHandoff {
  if (!record.received) return { status: 'pending' };
  const { turnId } = record;
  const { at: receivedAt } = record.received;
  return record.reported
    ? { status: 'reported', turnId, receivedAt, reportedAt: record.reported.at }
    : { status: 'received', turnId, receivedAt };
}

const resultTurnId = (record: SidechatHandoffRecord) => record.continuationTurnId ?? record.turnId;

export async function pendingSidechatHandoff(
  state: ConversationRows,
  { conversationId, turnId }: TurnView,
) {
  const record = await state.get(sidechatHandoffCollection, conversationId);
  if (record && !record.received && resultTurnId(record) === turnId) return record;
}

// Called in the transaction that settles the old turn and enqueues its replacement.
// A continuation of a later user question cannot take over the original dispatch.
export async function sidechatDispatchToContinue(state: ConversationRows, turn: TurnView) {
  const record = await pendingSidechatHandoff(state, turn);
  if (!record) return;
  const { conversationId, turnId } = turn;
  // Check before enqueue. A recovery appended after a user's question may
  // deliver its own result but must never auto-settle the user's newer work.
  const [latest] = await state.work({ conversationId, latest: true, limit: 1 });
  if (latest?.view.turnId !== turnId) record.hasFollowup = true;
  return record;
}

async function settledResult(
  state: ConversationRows,
  conversationId: string,
  record: SidechatHandoffRecord,
) {
  const work = await state.get('conversation-work', resultTurnId(record));
  if (!work || work.view.conversationId !== conversationId || work.phase !== 'settled') return null;
  const { state: status, runId } = work.view;
  // A second restart during recovery does not authorize replaying the task.
  // Keep its durable delivery pending unless we have a confirmed outcome.
  const uncertain =
    work.outcomeUnconfirmed ||
    (work.recoveringAfterRestart &&
      !work.cancelRequested &&
      (status === 'cancelled' || (status === 'succeeded' && !work.outputIds.length)));
  return { status: uncertain ? 'unknown_outcome' : status, runId };
}

export async function dispatchedSidechatResult(state: ConversationRows, conversationId: string) {
  const record = await state.get(sidechatHandoffCollection, conversationId);
  if (!record) return null;
  const result = await settledResult(state, conversationId, record);
  if (!result) return null;
  const { turnId } = record;
  const { status, runId } = result;
  const [reply] =
    runId && status === 'succeeded'
      ? await state.messages({ conversationId, originRunId: runId, latest: true, limit: 1 })
      : [];
  return { turnId, status, replyText: reply?.role === 'assistant' ? reply.text : '' };
}

export async function receiveSidechatResult(
  state: ConversationRows,
  source: { conversationId: string; turnId: string },
  message: MessageView,
) {
  const record = await state.get(sidechatHandoffCollection, source.conversationId);
  if (!record || record.turnId !== source.turnId || record.received)
    throw new ApplicationError('invalid_request', 'Result does not match the dispatched turn');
  const result = await settledResult(state, source.conversationId, record);
  if (!result || result.status === 'unknown_outcome')
    throw new ApplicationError('invalid_request', 'Sidechat result does not match a finished turn');
  await state.tx.delete(pendingCollection, source.conversationId);
  record.received = {
    mainConversationId: message.conversationId,
    messageId: message.messageId,
    at: message.createdAt,
  };
}

// The run handling a result can also write progress or an unrelated reply.
// Only mark the exact results cited by an output committed to Main Chat.
export async function reportSidechatResults(
  state: ConversationRows,
  message: MessageView,
  evidenceRefs: readonly string[] = [],
) {
  for (const ref of new Set(evidenceRefs)) {
    if (!ref.startsWith(prefix)) continue;
    const turnId = ref.slice(prefix.length);
    const source = await state.get('conversation-work', turnId);
    const record =
      source && (await state.get(sidechatHandoffCollection, source.view.conversationId));
    if (
      !record?.received ||
      record.reported ||
      record.turnId !== turnId ||
      record.received.mainConversationId !== message.conversationId
    )
      continue;
    record.reported = { messageId: message.messageId, at: message.createdAt };
  }
}

export async function readSidechatHandoffs(tx: StorageTransaction, conversationIds: string[]) {
  const rows = await tx.getMany<SidechatHandoffRecord>(sidechatHandoffCollection, conversationIds);
  return new Map(
    rows.map(({ id, value }) => [
      id,
      {
        handoff: sidechatHandoffView(value),
        settleTurnId: value.hasFollowup ? null : resultTurnId(value),
      },
    ]),
  );
}

/** Run IDs of sidechat turns already reported back to Main Chat, keyed by conversationId. */
export async function reportedSidechatRunIds(
  tx: StorageTransaction,
  conversationIds: readonly string[],
) {
  const rows = await tx.getMany<SidechatHandoffRecord>(sidechatHandoffCollection, conversationIds);
  const reported = rows.filter((row) => row.value.received && row.value.reported);
  if (!reported.length) return new Map<string, string>();
  const works = new Map(
    (
      await tx.getMany<Work>(
        'conversation-work',
        reported.map((row) => resultTurnId(row.value)),
      )
    ).map((row) => [row.id, row.value]),
  );
  const result = new Map<string, string>();
  for (const row of reported) {
    const work = works.get(resultTurnId(row.value));
    if (
      work?.phase === 'settled' &&
      work.view.conversationId === row.id &&
      work.view.state === 'succeeded' &&
      work.view.runId
    )
      result.set(row.id, work.view.runId);
  }
  return result;
}
