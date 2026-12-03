import type { ReceivedEvent, BatchReceipt } from './event.js';
import type { DecidedEventsBatch, DecisionFailureReason, DecisionInput } from './decision.js';

export type DecisionSnapshot = Omit<DecisionInput, 'batch_id' | 'events' | 'last_advancement'>;
export type EventRecord = {
  eventId: string;
  received: ReceivedEvent;
  /** The remaining decision window expired; original facts and past judgments remain searchable. */
  expiredAt?: string;
  /** Independent user/responsibility relevance; does not activate a conversation. */
  memoryDecision?: { tag: 'record' | 'trash'; batchId: string };
  /** Only this event's latest target judgments; complete immutable inputs live in event batches. */
  evaluation:
    | null
    | {
        status: 'decided';
        batchId: string;
        decisions: DecidedEventsBatch['events'][number]['decision_result'][];
      }
    | {
        status: 'pending';
        batchId: string;
        decisions: DecidedEventsBatch['events'][number]['decision_result'][];
        reason: DecisionFailureReason | 'provider_error';
        http_status?: number;
      }
    | {
        /** Input exceeded provider capacity; this attempt is terminal and leaves the queue. */
        status: 'discarded';
        batchId: string;
        decisions: DecidedEventsBatch['events'][number]['decision_result'][];
        reason: 'input_too_large';
        http_status?: number;
      };
  /** Detail projection for partially delivered multi-target events. */
  handoffs?: {
    target: import('./event.js').EventTarget;
    state: 'queued' | 'pending' | 'accepted';
  }[];
  /** Absent before a successful Decision; receipt confirms durable receipt, not Agent execution. */
  delivery?:
    | { status: 'queued' }
    | { status: 'pending'; reason: 'receipt_unconfirmed' | 'legacy_receipt_unconfirmed' }
    | { status: 'accepted'; receipt: BatchReceipt; receivedAt: string };
};
