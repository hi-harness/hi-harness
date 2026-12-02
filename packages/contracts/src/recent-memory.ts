/** An exact source partition. The owner and Agent always come from authentication. */
export interface RecentConversationRef {
  sourceKind: 'hi' | 'agent-main';
  connectionId: string;
  conversationId: string;
}

interface RecentMessageIdentity {
  messageId: string;
  sourceRevision: number;
  /** Original message time, including on edits and retractions. */
  sentAt: string;
}

interface RecentMessageBody {
  threadId?: string;
  authorId?: string;
  authorRole?: string;
  replyToMessageId?: string;
  text: string;
}

export type RecentMessageChange = RecentMessageIdentity &
  (({ op: 'upsert' } & RecentMessageBody) | { op: 'retract' });

export interface IngestRecentMessagesInput {
  conversation: RecentConversationRef;
  messages: readonly RecentMessageChange[];
}

export interface RecentMessageReceipt {
  messageId: string;
  sourceRevision: number;
  status: 'applied' | 'duplicate' | 'stale' | 'expired';
}

export interface RecentMessageHit extends RecentMessageIdentity, RecentMessageBody {
  conversation: RecentConversationRef;
  windowId?: string;
}

export interface RecentRecallOptions {
  conversations: readonly RecentConversationRef[];
  from?: string;
  to?: string;
  limit?: number;
}

export interface RecallRecentMessagesInput extends RecentRecallOptions {
  /** Empty string browses recent messages within the explicit partitions and time range. */
  query: string;
}

export interface ClaimRecentWindowInput {
  conversations: readonly RecentConversationRef[];
}

export interface RecentWindowClaim {
  windowId: string;
  revision: number;
  claimToken: string;
  leaseUntil: string;
  conversation: RecentConversationRef;
  messages: readonly RecentMessageHit[];
}

export interface FinishRecentWindowInput {
  windowId: string;
  revision: number;
  claimToken: string;
  outcome: 'processed' | 'skipped' | 'failed';
}

export type RecentJsonlFormat = 'codex' | 'hh-transcript' | 'hh-diagnostics';

export interface ImportRecentJsonlInput {
  /** Stable key for a caller-managed window or file revision. */
  importKey: string;
  format: RecentJsonlFormat;
  /** One-based source line. Subsequent batches start at the previous receipt's nextLine. */
  startLine: number;
  /** Complete JSONL records. Never a local file path. */
  jsonl: string;
}

export interface ImportRecentJsonlReceipt {
  /** ID shared by all batches in this window, used to delete the import. */
  id: string;
  nextLine: number;
  addedChunks: number;
  skippedRecords: number;
}

export interface DeleteRecentJsonlInput {
  id: string;
  /** Delete only these chunks. Omit to delete the entire import. */
  chunkIds?: readonly string[];
}

export interface RecallRecentJsonlInput {
  query: string;
  ids?: readonly string[];
  limit?: number;
}

export interface RecentJsonlChunk {
  id: string;
  chunkId: string;
  line: number;
  part: number;
  text: string;
  role: 'user' | 'assistant';
  occurredAt?: string;
}

export interface ListRecentMemoryInput {
  limit?: number;
  cursor?: string;
  /** Select only chunks from these imports. Omit to list all short-term memory in this scope. */
  ids?: readonly string[];
}

export type RecentMemoryListItem =
  | { kind: 'message'; item: RecentMessageHit }
  | { kind: 'jsonl'; item: RecentJsonlChunk };

export interface RecentMemoryPage {
  items: RecentMemoryListItem[];
  nextCursor?: string;
}
