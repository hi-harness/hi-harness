import type {
  RequestContext,
  Event,
  EventReceipt,
  Page,
  PageQuery,
  EventSearchQuery,
  DecisionEvaluation,
  EventRecord,
  EventTarget,
  BatchReceipt,
  DecisionRequest,
  DecisionRequestRecorder,
} from '@hh/contracts';

import type { EventBatch, EventDelivery, ReceiveCheckpoint } from '@hh/storage/ingestion-storage';

export type { EventBatch, EventDelivery } from '@hh/storage/ingestion-storage';

export interface EventDeliveryReceiver {
  /** Acknowledge durable acceptance, not execution; deduplicate by deliveryId. */
  accept(
    context: RequestContext,
    delivery: EventDelivery,
  ): Promise<BatchReceipt | { status: 'deferred' }>;
  /** Metadata-only admission; accepted means this delivery is already durably known. */
  admission?(
    context: RequestContext,
    target: EventTarget,
    deliveryId?: string,
  ): Promise<'ready' | 'accepted' | 'deferred'>;
}

export interface EventService {
  search(context: RequestContext, query: EventSearchQuery): Promise<Page<EventRecord>>;
  ingest(context: RequestContext, event: Event): Promise<EventReceipt>;
  /** Atomically publish source events without combining their Decision evaluations. */
  ingestBatch(
    context: RequestContext,
    events: readonly Event[],
    checkpoint?: ReceiveCheckpoint,
  ): Promise<readonly EventReceipt[]>;
  /** Exact persisted-ingress lookup; does not evaluate or deliver the event. */
  hasRequest(context: RequestContext, requestId: string): Promise<boolean>;
  get(context: RequestContext, eventId: string): Promise<EventRecord | null>;
  getBatch(context: RequestContext, batchId: string): Promise<EventBatch | null>;
  getRequest(
    context: RequestContext,
    eventId: string,
    batchId?: string,
  ): Promise<DecisionRequest | null>;
  /** Frozen target handoff, retained after acknowledgement for Runtime compilation. */
  getDelivery(context: RequestContext, deliveryId: string): Promise<EventDelivery | null>;
  list(context: RequestContext, query: PageQuery): Promise<Page<EventRecord>>;
  evaluate(context: RequestContext, eventId: string): Promise<EventRecord>;
  processBatch(
    context: RequestContext,
    settings: import('@hh/contracts').EventProcessingSettings,
    signal: AbortSignal,
  ): Promise<void>;
  processPending(context: RequestContext, retryPending?: boolean): Promise<void>;
  deliver(context: RequestContext, eventId: string): Promise<EventRecord>;
  processDeliveries(context: RequestContext): Promise<void>;
  deliveryConfigured(): boolean;
  decisionConfigured(context?: RequestContext): boolean | Promise<boolean>;
}

/** Stateless batch evaluation; ingestion and durable queues are separate capabilities. */
export interface EventDecisionService {
  decide(
    input: unknown,
    request?: RequestContext,
    recordRequest?: DecisionRequestRecorder,
    loadMemoryProfile?: () => Promise<string | undefined>,
  ): Promise<DecisionEvaluation>;
  /** Independent record/trash only; never changes routing judgments. */
  decideMemory(
    input: unknown,
    request?: RequestContext,
    recordRequest?: DecisionRequestRecorder,
  ): Promise<DecisionEvaluation>;
}
