import type { RecordTable } from './record-table.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  ApplicationError,
  type EventSearchQuery,
  type EventRecord,
  type Page,
} from '@hh/contracts';
import type { StoredRecord } from '@hh/storage';

export function searchEvents(
  db: DatabaseSync,
  scope: readonly string[],
  query: EventSearchQuery,
  table: RecordTable = 'records',
): Page<StoredRecord<EventRecord>> {
  const time = "julianday(json_extract(value, '$.received.event.timestamp'))";
  const clauses = ["tenant=? AND account=? AND agent=? AND collection='events'"];
  const params: SQLInputValue[] = [...scope];
  for (const [path, value] of [
    ['client.detail.plugin_id', query.source?.pluginId],
    ['client.detail.connection_id', query.source?.connectionId],
    ['client.app', query.source?.app],
  ] as const) {
    if (value !== undefined) {
      clauses.push(`json_extract(value, '$.received.event.${path}')=?`);
      params.push(value);
    }
  }
  if (query.from) {
    clauses.push(`${time}>=julianday(?)`);
    params.push(query.from);
  }
  if (query.to) {
    clauses.push(`${time}<=julianday(?)`);
    params.push(query.to);
  }
  if (query.query) {
    clauses.push(
      `EXISTS (SELECT 1 FROM json_tree(${table}.value, '$.received.event.body') WHERE type='text' AND instr(lower(atom), lower(?))>0)`,
    );
    params.push(query.query);
  }
  if (query.cursor) {
    let cursor: unknown;
    try {
      cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
    } catch {
      throw new ApplicationError('invalid_request', 'Invalid event cursor');
    }
    if (
      !Array.isArray(cursor) ||
      cursor.length !== 2 ||
      typeof cursor[0] !== 'number' ||
      !Number.isFinite(cursor[0]) ||
      typeof cursor[1] !== 'string'
    )
      throw new ApplicationError('invalid_request', 'Invalid event cursor');
    // SQLite does not infer the expression-index range from the tuple comparison alone.
    clauses.push(`${time}<=? AND (${time}, id)<(?, ?)`);
    params.push(cursor[0], cursor[0], cursor[1]);
  }
  const limit = query.limit ?? 20;
  const rows = db
    .prepare(
      `SELECT id, revision, value, ${time} AS event_time FROM ${table} WHERE ${clauses.join(' AND ')} ORDER BY event_time DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit + 1);
  const items = rows.slice(0, limit).map((row) => ({
    id: String(row['id']),
    revision: Number(row['revision']),
    value: JSON.parse(String(row['value'])) as EventRecord,
  }));
  const last = rows[items.length - 1];
  return {
    items,
    ...(rows.length > limit && last
      ? {
          nextCursor: Buffer.from(JSON.stringify([last['event_time'], last['id']])).toString(
            'base64url',
          ),
        }
      : {}),
  };
}
