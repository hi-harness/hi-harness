import type { SidechatSummary } from '@hi-harness/contracts';
import type { StorageTransaction } from '@hi-harness/storage';
import type { ConversationRows } from './conversation-rows.js';

/** One agent-requested settle per conversation, keyed by the conversation ID. */
export const selfSettleCollection = 'conversation-self-settles';

export interface SelfSettleRecord {
  runId: string;
  requestedAt: string;
}

/**
 * A settle request covers one turn: it applies only when that exact run
 * finished successfully and is still the conversation's latest turn.
 */
export function selfSettleApplies(
  session: Pick<SidechatSummary, 'status'>,
  turnState: string | undefined,
  turnRunId: string | undefined,
  record: SelfSettleRecord | undefined,
): boolean {
  return (
    record !== undefined &&
    (session.status === 'review' || session.status === 'done') &&
    turnState === 'succeeded' &&
    turnRunId === record.runId
  );
}

export async function readSelfSettles(tx: StorageTransaction, conversationIds: readonly string[]) {
  const rows = await tx.getMany<SelfSettleRecord>(selfSettleCollection, [...conversationIds]);
  return new Map(rows.map((row) => [row.id, row.value]));
}

export async function requestSelfSettle(
  state: ConversationRows,
  source: { conversationId: string; runId: string },
) {
  await state.put(selfSettleCollection, source.conversationId, {
    runId: source.runId,
    requestedAt: new Date().toISOString(),
  });
}
