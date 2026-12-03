import type { DecisionSnapshot, EventRecord, RequestContext } from '@hh/contracts';
import type { StorageService, StorageTransaction } from '@hh/storage';
import type { EventDecisionService, EventDeliveryReceiver } from './api.js';

export interface EventDependencies {
  storage: StorageService;
  processing?(
    tx: StorageTransaction,
    context: RequestContext,
  ): Promise<import('@hh/contracts').EventProcessingSettings>;
  dispatchEvents?(
    context: RequestContext,
    input: {
      attemptId: string;
      readMaterial: import('@hh/contracts').EventMaterialReader;
      instruction: string;
      signal: AbortSignal;
      submit(result: import('@hh/contracts').EventDispatch): Promise<void>;
    },
  ): Promise<void>;
  /** Persist derived queue records in the same transaction as each new event. */
  onPersist?(tx: StorageTransaction, record: EventRecord): Promise<void> | void;
  /** Atomic derived writes after a complete successful Decision. */
  onDecided?(tx: StorageTransaction, record: EventRecord): Promise<void> | void;
  /** Dedicated single-event evaluation, when available. */
  decision?: EventDecisionService;
  /** Budget admission is separate from the configured decision capability. */
  canStartBackground?: import('@hh/contracts').BackgroundAdmissionCheck;
  mergeWindowMs?(context: RequestContext): Promise<number>;
  /** Isolated target/admission failures retain queued work and do not block other targets. */
  onDeliveryError?(context: RequestContext, error: unknown): void;
  decisionEnabled?(context: RequestContext): Promise<boolean>;
  snapshot?(context: RequestContext, event: EventRecord['received']): Promise<DecisionSnapshot>;
  /** Shared routing context already contains USER.md. Undefined skips control signals. */
  memoryProfile?(
    context: RequestContext,
    event: EventRecord['received'],
    sharedRoutingContext?: boolean,
  ): Promise<string | undefined>;
  receiver?: EventDeliveryReceiver;
  /** Host policy: discard stale inbound facts before Decision, retaining history. */
  maxAgeSeconds?: number;
}
