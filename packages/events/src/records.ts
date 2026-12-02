import type { Event, EventRecord, EventTarget, RequestContext } from '@hh/contracts';
import type { StorageTransaction, StoredRecord } from '@hh/storage';
import type { EventDelivery } from './api.js';

export interface IngressEntry {
  /** Routing is frozen in the previous event batch; retry only the memory question. */
  memoryOnly?: boolean;
  eventId: string;
  state: 'new' | 'pending';
  /** Targets deferred because they were unavailable in a previous snapshot. */
  targets?: EventTarget[];
}

export interface InboxEntry {
  eventId: string;
  target: EventTarget;
  tag: 'do' | 'wait';
  enqueuedAt: string;
}

export interface SourceAdvancement {
  eventId: string;
  targets: EventTarget[];
  decidedAt: string;
}

export const inboxKey = (target: EventTarget, eventId: string) =>
  JSON.stringify([targetKey(target), eventId]);

export function sourceConversationKey(event: Event): string | undefined {
  const { connection_id, source_conversation_id } = event.client.detail;
  if (typeof connection_id !== 'string' || typeof source_conversation_id !== 'string')
    return undefined;
  return JSON.stringify([connection_id, event.client.app, source_conversation_id]);
}

export interface DeliveryEntry {
  delivery: EventDelivery;
  eventIds: string[];
  state: 'queued' | 'pending';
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

export async function listRecords<T>(tx: StorageTransaction, collection: string) {
  const records: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  do {
    const page = await tx.list<T>(collection, { limit: 100, ...(cursor ? { cursor } : {}) });
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}
