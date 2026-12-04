import type { Event, EventRecord, EventTarget, RequestContext } from '@hh/contracts';
import type { StorageTransaction, StoredRecord } from '@hh/storage';
import type { EventInboxMetadata } from '@hh/storage';
import type { DeliveryEntry, EventReadTransaction } from '@hh/storage/ingestion-storage';

export type { DeliveryEntry, IngressEntry, SourceAdvancement } from '@hh/storage/ingestion-storage';
export type InboxEntry = EventInboxMetadata;

export const inboxKey = (target: EventTarget, eventId: string) =>
  JSON.stringify([targetKey(target), eventId]);

export function sourceConversationKey(event: Event): string | undefined {
  const { connection_id, source_conversation_id } = event.client.detail;
  if (typeof connection_id !== 'string' || typeof source_conversation_id !== 'string')
    return undefined;
  return JSON.stringify([connection_id, event.client.app, source_conversation_id]);
}

export const targetKey = (target: EventTarget) => JSON.stringify([target.type, target.id]);
export const scopeKey = ({ scope }: RequestContext) =>
  JSON.stringify([scope.tenantId, scope.accountId, scope.agentId]);

export function assertCurrentEvent(record: EventRecord) {
  if (record.evaluation && !('batchId' in record.evaluation))
    throw new Error('event_data_migration_required');
}

export function assertCurrentDelivery(entry: DeliveryEntry) {
  if (!entry.delivery) throw new Error('event_data_migration_required');
}

export function listRecords<T>(tx: StorageTransaction, collection: string) {
  return readAllRows<T>((query) => tx.list(collection, query, 'events'));
}

export function eventQueueRecords(tx: EventReadTransaction) {
  return readAllRows(tx.queue.page);
}

async function readAllRows<T>(
  pageRows: (
    query: import('@hh/contracts').PageQuery,
  ) => Promise<import('@hh/contracts').Page<StoredRecord<T>>>,
) {
  const records: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  do {
    const page = await pageRows({ limit: 100, ...(cursor ? { cursor } : {}) });
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

export async function lastAdvancement(
  tx: EventReadTransaction,
  record: EventRecord,
): Promise<import('@hh/contracts').DecisionInput['last_advancement']> {
  const sourceKey = sourceConversationKey(record.received.event);
  if (!sourceKey) return undefined;
  const previous = (await tx.sourceProgress.get(sourceKey))?.value;
  if (!previous || previous.eventId === record.eventId) return undefined;
  const source = await tx.events.get(previous.eventId);
  if (!source) throw new Error('event_not_found');
  const { request_id, timestamp, body } = source.value.received.event;
  return {
    eventId: previous.eventId,
    request_id,
    timestamp,
    body,
    targets: previous.targets,
    decided_at: previous.decidedAt,
  };
}
