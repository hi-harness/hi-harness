import { eventIdFromRequestId } from '@hh/contracts/event-id';
import type { DatabaseSync } from 'node:sqlite';

const referenceCollections = new Set([
  'events',
  'event_queue',
  'event_deliveries',
  'event_delivery_queue',
  'event_inbox',
  'memory-event-queue',
  'conversation-messages',
  'conversation-runs',
  'conversation-run-details',
  'conversation-work',
  'conversation-work-requests',
]);

const unfinishedCollections = new Set([
  'event_queue',
  'event_delivery_queue',
  'event_inbox',
  'memory-event-queue',
]);

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function jsonObject(source: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(source) as unknown);
  } catch {
    return undefined;
  }
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}

/** Only these small type-specific metadata tables are retained while processing bulk rows. */
export class SqliteV2EventRetention {
  readonly #batch;
  readonly #pending;
  readonly #archive;
  readonly #hasBatch;
  readonly #hasPending;
  readonly #wasArchived;
  #unreadableReference = false;

  constructor(private readonly db: DatabaseSync) {
    db.exec(
      'CREATE TEMP TABLE v2_migration_batch_refs(id TEXT PRIMARY KEY) WITHOUT ROWID;' +
        'CREATE TEMP TABLE v2_migration_pending_events(id TEXT PRIMARY KEY) WITHOUT ROWID;' +
        'CREATE TEMP TABLE v2_migration_archived_batches(id TEXT PRIMARY KEY) WITHOUT ROWID;',
    );
    this.#batch = db.prepare('INSERT OR IGNORE INTO temp.v2_migration_batch_refs VALUES (?)');
    this.#pending = db.prepare('INSERT OR IGNORE INTO temp.v2_migration_pending_events VALUES (?)');
    this.#archive = db.prepare('INSERT INTO temp.v2_migration_archived_batches VALUES (?)');
    this.#hasBatch = db.prepare('SELECT 1 FROM temp.v2_migration_batch_refs WHERE id=?');
    this.#hasPending = db.prepare('SELECT 1 FROM temp.v2_migration_pending_events WHERE id=?');
    this.#wasArchived = db.prepare('SELECT 1 FROM temp.v2_migration_archived_batches WHERE id=?');
  }

  static observes(collection: string): boolean {
    return referenceCollections.has(collection);
  }

  observe(collection: string, id: string, payload: string): void {
    const value = jsonObject(payload);
    if (!value) {
      this.#unreadableReference = true;
      return;
    }
    // Event decisions, handoffs, and the message capsule use separate batch-reference fields.
    this.#retainBatch(object(value.evaluation)?.batchId);
    this.#retainBatch(object(value.memoryDecision)?.batchId);
    this.#retainBatch(object(value.group)?.batchId);
    this.#retainBatch(value.dispatchBatchId);
    this.#retainBatch(object(value.eventReference)?.decisionBatchId);
    this.#retainBatch(object(object(value.trigger)?.eventReference)?.decisionBatchId);
    this.#retainBatch(object(value.delivery)?.dispatchBatchId);
    // Old message and Run records can still look up the original decision batch
    // after the same event has acquired a newer evaluation.
    const sourceRef = string(value.sourceRef);
    if (sourceRef?.startsWith('event:')) this.#retainBatch(sourceRef.slice('event:'.length));
    this.#retainEventTrigger(value.trigger);
    this.#retainEventTrigger(value.runTrigger);
    this.#retainEventTrigger(value.inputTrigger);
    this.#retainEventTrigger(object(value.run)?.trigger);
    this.#retainEventTrigger(object(value.context)?.runTrigger);
    if (Array.isArray(value.eventReferences))
      for (const reference of value.eventReferences)
        this.#retainBatch(object(reference)?.decisionBatchId);

    if (unfinishedCollections.has(collection)) {
      this.#retainEvent(value.eventId);
      // The ingress row is keyed by event ID while other queues may use a delivery ID.
      if (collection === 'event_queue') this.#retainEvent(id);
      if (Array.isArray(value.eventIds))
        for (const event of value.eventIds) this.#retainEvent(event);
    }
  }

  #retainBatch(value: unknown): void {
    const id = string(value);
    if (id !== undefined) this.#batch.run(id);
  }

  #retainEventTrigger(value: unknown): void {
    const trigger = object(value);
    if (trigger?.kind === 'event') this.#retainBatch(trigger.sourceId);
  }

  #retainEvent(value: unknown): void {
    const id = string(value);
    if (id !== undefined) this.#pending.run(id);
  }

  archiveBatch(id: string, payload: string, cutoff: number): boolean {
    const value = jsonObject(payload);
    const when = Date.parse(string(value?.evaluatedAt) ?? '');
    const input = object(value?.input);
    if (
      this.#unreadableReference ||
      !Number.isFinite(when) ||
      when >= cutoff ||
      !object(value?.result) ||
      this.#hasBatch.get(id) ||
      !input ||
      !Array.isArray(input.events) ||
      input.events.length === 0
    )
      return false;
    for (const item of input.events) {
      const request = string(object(object(item)?.event)?.request_id);
      if (!request || this.#hasPending.get(eventIdFromRequestId(request))) return false;
    }
    this.#archive.run(id);
    return true;
  }

  archiveRequest(id: string): boolean {
    return this.#wasArchived.get(id) !== undefined;
  }

  close(): void {
    this.db.exec(
      'DROP TABLE IF EXISTS temp.v2_migration_archived_batches;' +
        'DROP TABLE IF EXISTS temp.v2_migration_pending_events;' +
        'DROP TABLE IF EXISTS temp.v2_migration_batch_refs;',
    );
  }
}
