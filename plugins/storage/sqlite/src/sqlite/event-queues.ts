import type { RecordTable } from './record-table.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { StorageTransaction } from '@hh/storage';

/** SQL projections keep queue enumeration independent of the size of event bodies. */
export function eventQueueQueries(
  db: DatabaseSync,
  scope: readonly string[],
  check: () => void,
  table: RecordTable = 'records',
): Pick<
  StorageTransaction,
  'eventInboxTargets' | 'eventInboxPage' | 'eventDeliveryPage' | 'eventOutstanding'
> {
  const targetKey =
    "json_array(json_extract(value,'$.target.type'),json_extract(value,'$.target.id'))";
  const deliveryTarget =
    "json_array(json_extract(value,'$.delivery.target.type'),json_extract(value,'$.delivery.target.id'))";
  const scoped = 'tenant=? AND account=? AND agent=?';
  function limit(value: number, max: number) {
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error('invalid_page_size');
    return value;
  }
  const key = (target: { type: string; id: string }) => JSON.stringify([target.type, target.id]);
  return {
    async eventInboxTargets(query) {
      check();
      const rows = db
        .prepare(
          `SELECT ${targetKey} AS key FROM ${table}
        WHERE ${scoped} AND collection='event_inbox' AND json_extract(value,'$.tag')='do'
          AND ${targetKey}>? GROUP BY ${targetKey} ORDER BY ${targetKey} LIMIT ?`,
        )
        .all(...scope, query.cursor ?? '', limit(query.limit, 100) + 1);
      const items = rows.slice(0, query.limit).map((row) => {
        const value = String(row['key']);
        const [type, id] = JSON.parse(value);
        return { key: value, target: { type, id } };
      });
      return { items, ...(rows.length > query.limit ? { nextCursor: items.at(-1)!.key } : {}) };
    },
    async eventInboxPage(query) {
      check();
      const cursor = query.cursor ? (JSON.parse(query.cursor) as [string, string]) : ['', ''];
      const params: SQLInputValue[] = [...scope, key(query.target), cursor[0]!, cursor[1]!];
      if (query.through) params.push(query.through);
      const rows = db
        .prepare(
          `SELECT id,revision,json_extract(value,'$.eventId') AS eventId,
          json_extract(value,'$.tag') AS tag,json_extract(value,'$.group') AS dispatchGroup,json_extract(value,'$.enqueuedAt') AS enqueuedAt
        FROM ${table} WHERE ${scoped} AND collection='event_inbox' AND ${targetKey}=?
          AND (json_extract(value,'$.enqueuedAt'),id)>(?,?)
          ${query.through ? "AND json_extract(value,'$.enqueuedAt')<=?" : ''}
          ${query.actionOnly ? "AND json_extract(value,'$.tag')='do'" : ''}
        ORDER BY json_extract(value,'$.enqueuedAt'),id LIMIT ?`,
        )
        .all(...params, limit(query.limit, 100) + 1);
      const items = rows.slice(0, query.limit).map((row) => ({
        id: String(row['id']),
        revision: Number(row['revision']),
        value: {
          eventId: String(row['eventId']),
          target: query.target,
          ...(row['dispatchGroup']
            ? {
                group: JSON.parse(String(row['dispatchGroup'])) as {
                  batchId: string;
                  index: number;
                },
              }
            : {}),
          tag: row['tag'] as 'do' | 'wait',
          enqueuedAt: String(row['enqueuedAt']),
        },
      }));
      const last = items.at(-1);
      return {
        items,
        ...(rows.length > query.limit && last
          ? { nextCursor: JSON.stringify([last.value.enqueuedAt, last.id]) }
          : {}),
      };
    },
    async eventDeliveryPage(query) {
      check();
      const params: SQLInputValue[] = [...scope, query.cursor ?? ''];
      if (query.state) params.push(query.state);
      if (query.target) params.push(key(query.target));
      if (query.eventId) params.push(query.eventId);
      const rows = db
        .prepare(
          `SELECT id,${deliveryTarget} AS target,json_extract(value,'$.state') AS state
        FROM ${table} WHERE ${scoped} AND collection='event_delivery_queue' AND id>?
        ${query.state ? "AND json_extract(value,'$.state')=?" : ''}
        ${query.target ? `AND ${deliveryTarget}=?` : ''}
        ${query.eventId ? `AND EXISTS (SELECT 1 FROM json_each(json_extract(${table}.value,'$.eventIds')) WHERE value=?)` : ''}
        ORDER BY id LIMIT ?`,
        )
        .all(...params, limit(query.limit, 10) + 1);
      const items = rows.slice(0, query.limit).map((row) => {
        const [type, id] = JSON.parse(String(row['target']));
        return {
          id: String(row['id']),
          target: { type, id },
          state: row['state'] as 'queued' | 'pending',
        };
      });
      return { items, ...(rows.length > query.limit ? { nextCursor: items.at(-1)!.id } : {}) };
    },
    async eventOutstanding(eventId) {
      check();
      const row = db
        .prepare(
          `SELECT json_extract(value,'$.state') AS state FROM ${table}
        WHERE ${scoped} AND collection='event_delivery_queue'
        AND EXISTS (SELECT 1 FROM json_each(json_extract(${table}.value,'$.eventIds')) WHERE value=?)
        ORDER BY (json_extract(value,'$.state')='pending') DESC LIMIT 1`,
        )
        .get(...scope, eventId);
      if (row) return row['state'] as 'queued' | 'pending';
      return db
        .prepare(
          `SELECT 1 FROM ${table} WHERE ${scoped} AND collection='event_inbox'
        AND json_extract(value,'$.eventId')=? LIMIT 1`,
        )
        .get(...scope, eventId)
        ? 'queued'
        : null;
    },
  };
}
