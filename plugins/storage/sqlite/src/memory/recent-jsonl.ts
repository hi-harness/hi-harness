import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ApplicationError, type RecentJsonlChunk, type RecentMemoryListItem } from '@hh/contracts';
import type { RecentJsonlStore } from '@hh/memory/storage-ports';
import { hit as messageHit } from './recent-memory.js';
import { scopeValues, transaction } from '../sqlite/index.js';

type Row = Record<string, unknown>;
type Cursor = [time: number, kind: 0 | 1, rowId: number];

function cursorValues(cursor?: string): Cursor {
  if (cursor === undefined) return [Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER];
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(cursor))
    throw new ApplicationError('invalid_request', 'invalid_recent_memory_cursor');
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ApplicationError('invalid_request', 'invalid_recent_memory_cursor');
  }
  if (!Array.isArray(decoded) || decoded.length !== 3)
    throw new ApplicationError('invalid_request', 'invalid_recent_memory_cursor');
  const [time, kind, rowId] = decoded;
  if (
    !Number.isSafeInteger(time) ||
    (kind !== 0 && kind !== 1) ||
    !Number.isSafeInteger(rowId) ||
    rowId < 1
  )
    throw new ApplicationError('invalid_request', 'invalid_recent_memory_cursor');
  return [time, kind, rowId];
}

function chunkHit(row: Row): RecentJsonlChunk {
  const id = String(row['import_id']);
  const line = Number(row['line']);
  const part = Number(row['part']);
  return {
    id,
    chunkId: `${id}:${line}:${part}`,
    line,
    part,
    text: String(row['body']),
    role: row['role'] as RecentJsonlChunk['role'],
    ...(row['occurred_at'] === null ? {} : { occurredAt: String(row['occurred_at']) }),
  };
}

/** Stores caller-managed batches of searchable excerpts. The source file stays with the caller. */
export function createRecentJsonlStore(db: DatabaseSync): RecentJsonlStore {
  const findImport = db.prepare(`SELECT * FROM memory_recent_jsonl_imports
    WHERE tenant=? AND account=? AND agent=? AND import_key_hash=?`);
  const findById = db.prepare(`SELECT deleted FROM memory_recent_jsonl_imports
    WHERE tenant=? AND account=? AND agent=? AND id=?`);
  const insertImport = db.prepare(`INSERT INTO memory_recent_jsonl_imports
    (id, tenant, account, agent, import_key_hash, format, last_start_line, next_line,
      last_hash, last_added_chunks, last_skipped_records)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const advanceImport = db.prepare(`UPDATE memory_recent_jsonl_imports
    SET last_start_line=?, next_line=?, last_hash=?, last_added_chunks=?, last_skipped_records=?
    WHERE id=?`);
  const markDeleted = db.prepare(`UPDATE memory_recent_jsonl_imports SET deleted=1, format=NULL,
    last_start_line=NULL, next_line=NULL, last_hash=NULL, last_added_chunks=NULL,
    last_skipped_records=NULL WHERE id=?`);
  const deleteChunks = db.prepare('DELETE FROM memory_recent_jsonl_chunks WHERE import_id=?');
  const deleteChunk = db.prepare(
    'DELETE FROM memory_recent_jsonl_chunks WHERE import_id=? AND line=? AND part=?',
  );
  const insertChunk = db.prepare(`INSERT INTO memory_recent_jsonl_chunks
    (import_id,tenant,account,agent,line,part,body,role,occurred_at,indexed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING row_id`);
  const insertIndex = db.prepare(
    'INSERT INTO memory_recent_jsonl_fts(rowid,search_text) VALUES (?,?)',
  );
  // Apply the page limit to each source before merging. The source tag breaks ties between row IDs.
  const listPage = db.prepare(`
    WITH message_page AS (
      SELECT sent_at AS sort_time, 0 AS kind, id AS row_id FROM memory_recent_messages
      WHERE tenant=? AND account=? AND agent=? AND state='active' AND expires_at>?
        AND ? IS NULL
        AND (sent_at, 0, id) < (?, ?, ?)
      ORDER BY sent_at DESC, id DESC LIMIT ?
    ), jsonl_page AS (
      SELECT indexed_at AS sort_time, 1 AS kind, row_id FROM memory_recent_jsonl_chunks
      WHERE tenant=? AND account=? AND agent=? AND (indexed_at, 1, row_id) < (?, ?, ?)
        AND (? IS NULL OR import_id IN (SELECT value FROM json_each(?)))
      ORDER BY indexed_at DESC, row_id DESC LIMIT ?
    ), page AS (
      SELECT * FROM message_page UNION ALL SELECT * FROM jsonl_page
      ORDER BY sort_time DESC, kind DESC, row_id DESC LIMIT ?
    )
    SELECT page.*, m.source_kind, m.connection_id, m.conversation_id, m.source_message_id,
      m.source_revision, m.sent_at, m.thread_key, m.author_id, m.author_role, m.reply_to_message_id,
      m.window_id, c.import_id, c.line, c.part, c.role, c.occurred_at,
      COALESCE(m.body, c.body) AS body
    FROM page
    LEFT JOIN memory_recent_messages AS m ON page.kind=0 AND m.id=page.row_id
    LEFT JOIN memory_recent_jsonl_chunks AS c ON page.kind=1 AND c.row_id=page.row_id
    ORDER BY page.sort_time DESC, page.kind DESC, page.row_id DESC
  `);
  const recallScope = `c.tenant=? AND c.account=? AND c.agent=?
    AND (? IS NULL OR c.import_id IN (SELECT value FROM json_each(?)))`;
  const browseChunks = db.prepare(`SELECT c.* FROM memory_recent_jsonl_chunks AS c
    WHERE ${recallScope} ORDER BY c.indexed_at DESC, c.row_id DESC LIMIT ?`);
  const searchChunks = db.prepare(`SELECT c.* FROM memory_recent_jsonl_fts
    CROSS JOIN memory_recent_jsonl_chunks AS c ON c.row_id=memory_recent_jsonl_fts.rowid
    WHERE memory_recent_jsonl_fts MATCH ? AND ${recallScope}
    ORDER BY bm25(memory_recent_jsonl_fts), c.indexed_at DESC, c.row_id DESC LIMIT ?`);

  return {
    async importBatch(scope, input, now) {
      const key = scopeValues(scope);
      const importKeyHash = createHash('sha256').update(input.importKey).digest('hex');
      return transaction(db, () => {
        const previous = findImport.get(...key, importKeyHash);
        const id = previous ? String(previous['id']) : randomUUID();
        const { format, startLine, nextLine, hash, chunks, skippedRecords } = input;
        if (previous) {
          if (previous['deleted'] === 1)
            throw new ApplicationError('conflict', 'recent_jsonl_import_deleted');
          if (previous['format'] !== format)
            throw new ApplicationError('conflict', 'recent_jsonl_format_conflict');
          if (
            previous['last_start_line'] === startLine &&
            previous['next_line'] === nextLine &&
            previous['last_hash'] === hash
          ) {
            return {
              id,
              nextLine,
              addedChunks: Number(previous['last_added_chunks']),
              skippedRecords: Number(previous['last_skipped_records']),
            };
          }
          if (previous['next_line'] !== startLine)
            throw new ApplicationError('conflict', 'recent_jsonl_batch_out_of_order');
          advanceImport.run(startLine, nextLine, hash, chunks.length, skippedRecords, id);
        } else {
          insertImport.run(
            id,
            ...key,
            importKeyHash,
            format,
            startLine,
            nextLine,
            hash,
            chunks.length,
            skippedRecords,
          );
        }
        for (const chunk of chunks) {
          const row = insertChunk.get(
            id,
            ...key,
            chunk.line,
            chunk.part,
            chunk.text,
            chunk.role,
            chunk.occurredAt ?? null,
            now,
          )!;
          insertIndex.run(Number(row['row_id']), chunk.searchText);
        }
        return { id, nextLine, addedChunks: chunks.length, skippedRecords };
      });
    },
    async remove(scope, id, chunkIds) {
      const key = scopeValues(scope);
      return transaction(db, () => {
        const row = findById.get(...key, id);
        if (!row) return false;
        if (row['deleted'] === 1) return true;
        if (chunkIds === undefined) {
          deleteChunks.run(id);
          markDeleted.run(id);
        } else {
          for (const chunkId of chunkIds) {
            const [owner, line, part] = chunkId.split(':');
            const lineNumber = Number(line);
            const partNumber = Number(part);
            if (
              owner === id &&
              Number.isSafeInteger(lineNumber) &&
              Number.isSafeInteger(partNumber) &&
              chunkId === `${id}:${lineNumber}:${partNumber}`
            )
              deleteChunk.run(id, lineNumber, partNumber);
          }
        }
        return true;
      });
    },
    async recall(scope, input) {
      const key = scopeValues(scope);
      const ids = input.ids ? JSON.stringify(input.ids) : null;
      const terms = [...new Set(input.terms)].map((term) => `"${term.replaceAll('"', '""')}"`);
      const rows = terms.length
        ? searchChunks.all(terms.join(' OR '), ...key, ids, ids, input.limit)
        : browseChunks.all(...key, ids, ids, input.limit);
      return rows.map(chunkHit);
    },
    async list(scope, input, now) {
      const key = scopeValues(scope);
      const cursor = cursorValues(input.cursor);
      const pageSize = input.limit + 1;
      const ids = input.ids ? JSON.stringify(input.ids) : null;
      const rows = listPage.all(
        ...key,
        now,
        ids,
        ...cursor,
        pageSize,
        ...key,
        ...cursor,
        ids,
        ids,
        pageSize,
        pageSize,
      );
      const page = rows.slice(0, input.limit);
      const items = page.map(
        (row): RecentMemoryListItem =>
          row['kind'] === 1
            ? { kind: 'jsonl', item: chunkHit(row) }
            : { kind: 'message', item: messageHit(row) },
      );
      const last = page.at(-1);
      if (!last || rows.length <= input.limit) return { items };
      const next = [last['sort_time'], last['kind'], last['row_id']];
      return { items, nextCursor: Buffer.from(JSON.stringify(next)).toString('base64url') };
    },
  };
}
