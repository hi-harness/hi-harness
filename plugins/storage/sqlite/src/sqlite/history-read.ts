import { byteLimit, timeoutHint } from './history-page.js';
import { Worker } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import {
  ApplicationError,
  assertDataScope,
  type ConversationHistoryQuery,
  type DataScope,
  type JsonValue,
  type RequestContext,
} from '@hh/contracts';
import type { StorageMigrationIdentity } from '@hh/storage/migration';

const owner = 'tenant=? AND account=? AND agent=?';
export type Source = { bytes: number; value: string | null; checkedHeaders?: number };
export type HistoryRead =
  | {
      op: 'source';
      collection: string;
      id: string;
      remaining: number;
      from?: string;
      to?: string;
      headerLimit?: number;
    }
  | { op: 'view'; id: string }
  | {
      op: 'messages';
      conversation: string;
      seq: number;
      reverse: boolean;
      limit: number;
      remaining: number;
      from?: string;
      to?: string;
      day: number;
      row: number;
    }
  | { op: 'runs'; conversation: string; run: string; inclusive: boolean; limit: number };

export function readHistorySource(
  db: DatabaseSync,
  scope: string[],
  q: HistoryRead,
  table: 'records' | 'conversation_records',
) {
  switch (q.op) {
    case 'view':
      return !!db
        .prepare(
          `SELECT 1 FROM ${table} WHERE ${owner} AND collection='conversation-views' AND id=?`,
        )
        .get(...scope, q.id);
    case 'source':
      if (q.collection === 'conversation-run-details' && (q.from || q.to)) {
        // Reuse the released Run-only JSON projection. SQLite bounds the source by size
        // before touching JSON. Screen small message-header sets by their own timestamps:
        // Run start/end are lifecycle events and do not bound every message timestamp.
        const time = "json_extract(run,'$.messages['||m.key||'].createdAt')";
        const outside = `NOT EXISTS (SELECT 1 FROM json_each(run,'$.messages') m
          WHERE ${time} IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ',${time}) IS NOT ${time} OR (${q.from ? `${time} >= ?` : '1'} AND ${q.to ? `${time} < ?` : '1'}))`;
        // Only canonical UTC timestamps can be compared lexically. Other timestamp formats and longer
        // message lists use the normal worker-side filter. Preserve source byte accounting.
        try {
          return (
            db
              .prepare(
                `WITH detail AS MATERIALIZED (
            SELECT octet_length(value) AS bytes,CASE WHEN octet_length(value)<=? THEN jsonb_extract(value,'$.run') END AS run
            FROM ${table} WHERE ${owner} AND collection=? AND id=?
          ), evaluated AS MATERIALIZED (SELECT *,CASE WHEN json_array_length(run,'$.messages') BETWEEN 1 AND ? AND ${outside}
            THEN json_array_length(run,'$.messages') ELSE 0 END AS checkedHeaders FROM detail)
            SELECT bytes,checkedHeaders,CASE WHEN run IS NULL THEN NULL WHEN checkedHeaders>0
            THEN json_object('run',json_object('runId',run->>'$.runId','conversationId',run->>'$.conversationId',
              'sessionId',run->>'$.sessionId','messages',json('[]'))) ELSE json_object('run',json(run)) END AS value
            FROM evaluated`,
              )
              .get(
                q.remaining,
                ...scope,
                q.collection,
                q.id,
                Math.min(64, q.headerLimit ?? 0),
                ...(q.from ? [new Date(q.from).toISOString()] : []),
                ...(q.to ? [new Date(q.to).toISOString()] : []),
              ) ?? null
          );
        } catch (e) {
          // SQLite limits JSON nesting. Historical tool payloads can exceed its limit.
          if (
            !(
              e instanceof Error &&
              'code' in e &&
              e.code === 'ERR_SQLITE_ERROR' &&
              e.message === 'malformed JSON'
            )
          )
            throw e;
        }
      }
      return (
        db
          .prepare(
            `SELECT octet_length(value) AS bytes,
      CASE WHEN octet_length(value)<=? THEN value END AS value FROM ${table}
      WHERE ${owner} AND collection=? AND id=?`,
          )
          .get(q.remaining, ...scope, q.collection, q.id) ?? null
      );
    case 'messages': {
      const seq = "json_extract(value,'$.seq')";
      const day =
        "CASE WHEN json_extract(value,'$.createdAt') GLOB '[0-9]*' THEN julianday(json_extract(value,'$.createdAt')) END";
      const dir = q.reverse ? 'DESC' : 'ASC',
        op = q.reverse ? '<' : '>';
      const timed = q.from !== undefined || q.to !== undefined;
      const base = `WHERE ${owner} AND collection='conversation-messages'`;
      // Each release already provides these two indexes. Time ranges seek by date and
      // rowid; a conversation-only page seeks by sequence. Neither orders an unbounded result.
      const headers = timed
        ? db
            .prepare(
              `SELECT id,rowid AS row,${day} AS day FROM ${table} INDEXED BY records_chat_message_time
        ${base} ${q.from ? 'AND ' + day + '>=julianday(?)' : ''} ${q.to ? 'AND ' + day + '<julianday(?)' : ''}
        AND ${day}${op}=? AND (${day},rowid)${op}(?,?) ORDER BY ${day} ${dir},rowid ${dir} LIMIT ?`,
            )
            .all(
              ...scope,
              ...(q.from ? [q.from] : []),
              ...(q.to ? [q.to] : []),
              q.day,
              q.day,
              q.row,
              q.limit,
            )
        : db
            .prepare(
              `SELECT id,${seq} AS seq FROM ${table} INDEXED BY records_chat_message_seq ${base}
        AND json_extract(value,'$.conversationId')=? AND ${seq}${op}? ORDER BY ${seq} ${dir} LIMIT ?`,
            )
            .all(...scope, q.conversation, q.seq, q.limit);
      const load =
        db.prepare(`SELECT octet_length(value) AS bytes, CASE WHEN octet_length(value)<=? THEN value END AS value
        FROM ${table} WHERE ${owner} AND collection='conversation-messages' AND id=?`);
      const rows = [];
      let bytes = 0;
      for (const h of headers) {
        if (bytes >= 65536) break;
        const id = String(h['id']);
        if (timed) {
          // conversationMessageKey encodes [conversationId, seq]. Other conversations
          // consume a candidate slot, but their bodies never enter the worker.
          const prefix = JSON.stringify(q.conversation);
          if (!id.startsWith('[' + prefix + ',')) {
            rows.push({ ...h, other: true });
            continue;
          }
        }
        const body = load.get(q.remaining - bytes, ...scope, id)!;
        if (body['value'] !== null) bytes += Number(body['bytes']);
        rows.push({ ...h, ...body });
        if (body['value'] === null && Number(body['bytes']) <= byteLimit) break;
      }
      return { rows, bytes, exhausted: rows.length === headers.length && headers.length < q.limit };
    }
    case 'runs':
      return db
        .prepare(
          `SELECT id FROM ${table} INDEXED BY records_chat_runs_conversation
      WHERE ${owner} AND collection='conversation-run-index' AND json_extract(value,'$')=?
      AND id ${q.inclusive ? '>=' : '>'} ? ORDER BY id LIMIT ?`,
        )
        .all(...scope, q.conversation, q.run, q.limit);
  }
}

type HistorySource =
  | { read(query: HistoryRead, shouldRead: () => boolean): Promise<unknown> }
  | { file: StorageMigrationIdentity };

function historyScope(scope: DataScope) {
  return [scope.tenantId, scope.accountId, scope.agentId];
}

function createWorkerHistoryReader(
  sourceForScope: (scope: DataScope) => HistorySource | undefined,
) {
  let active = 0;
  return async (
    context: RequestContext,
    q: ConversationHistoryQuery,
    start = performance.now(),
  ): Promise<JsonValue> => {
    assertDataScope(context.scope);
    const timeout = {
      items: [],
      partial: true,
      reason: 'timeout',
      scannedRecords: 0,
      message: timeoutHint,
    };
    if (performance.now() >= start + 7000) return timeout;
    if (active >= 2)
      return {
        items: [],
        partial: true,
        reason: 'busy',
        scannedRecords: 0,
        message: 'History search is busy. Retry with the same filters.',
      };
    const source = sourceForScope(context.scope);
    if (!source) throw new ApplicationError('not_found', 'History scope not found.');
    const w = new Worker(new URL('./history-worker.js', import.meta.url), {
      execArgv: [],
      workerData: {
        q,
        start,
        scope: historyScope(context.scope),
        principal: context.principalId,
        delegation: context.delegationRef,
        ...('file' in source ? { file: source.file } : {}),
      },
    });
    active++;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<JsonValue>((resolve, reject) => {
        timer = setTimeout(() => resolve(timeout), Math.max(0, start + 7000 - performance.now()));
        w.once('error', reject);
        w.once('exit', () => reject(new Error('History worker exited')));
        w.on('message', async (m) => {
          if ('result' in m) return resolve(m.result);
          if ('error' in m) return reject(new ApplicationError(m.error, m.message));
          if (!('read' in source)) return reject(new Error('Unexpected history worker read'));
          try {
            const value = await source.read(m.request, () => !closed && performance.now() < m.end);
            if (!closed) w.postMessage({ id: m.id, value });
          } catch (e) {
            if (!closed) reject(e);
          }
        });
      });
    } finally {
      closed = true;
      clearTimeout(timer);
      await w.terminate();
      active--;
    }
  };
}

// The single-file layout keeps its exclusive connection and dispatches indexed seeks on its queue.
export function createHistoryReader(db: DatabaseSync, read: <T>(op: () => T) => Promise<T>) {
  return createWorkerHistoryReader((scope) => {
    const values = historyScope(scope);
    return {
      read: (query, shouldRead) =>
        read(() => (shouldRead() ? readHistorySource(db, values, query, 'records') : undefined)),
    };
  });
}

/** Route all parts of a split-layout history query to one bounded read-only worker. */
export function createReadOnlyHistoryReader(
  resolveFile: (scope: DataScope) => StorageMigrationIdentity | undefined,
) {
  return createWorkerHistoryReader((scope) => {
    const file = resolveFile(scope);
    return file ? { file } : undefined;
  });
}
