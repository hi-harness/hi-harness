import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ApplicationError, type RecentMessageHit } from '@hh/contracts';
import type { IndexedRecentMessageChange, RecentMemoryStore } from '@hh/memory/storage-ports';
import { scopeValues, transaction } from '../sqlite/index.js';

const MINUTE = 60_000;
const RETENTION = 48 * 60 * MINUTE;
const IDLE = 5 * MINUTE;
const MAX_AGE = 30 * MINUTE;
const LEASE = 5 * MINUTE;
const WINDOW_MESSAGES = 60;
const WINDOW_CHARACTERS = 3_000;
const allowedCte = `WITH allowed AS (
  SELECT DISTINCT json_extract(value, '$.sourceKind') AS source_kind,
    json_extract(value, '$.connectionId') AS connection_id,
    json_extract(value, '$.conversationId') AS conversation_id FROM json_each(?)
)`;
const allowedKey = `allowed.source_kind=r.source_kind AND allowed.connection_id=r.connection_id
  AND allowed.conversation_id=r.conversation_id`;
const allowedConversation = `EXISTS (SELECT 1 FROM allowed WHERE ${allowedKey})`;

type Row = Record<string, unknown>;

function conversation(row: Row): RecentMessageHit['conversation'] {
  return {
    sourceKind: row['source_kind'] as RecentMessageHit['conversation']['sourceKind'],
    connectionId: String(row['connection_id']),
    conversationId: String(row['conversation_id']),
  };
}

export function hit(row: Row): RecentMessageHit {
  return {
    conversation: conversation(row),
    messageId: String(row['source_message_id']),
    sourceRevision: Number(row['source_revision']),
    sentAt: new Date(Number(row['sent_at'])).toISOString(),
    ...(row['thread_key'] ? { threadId: String(row['thread_key']) } : {}),
    ...(row['author_id'] === null ? {} : { authorId: String(row['author_id']) }),
    ...(row['author_role'] === null ? {} : { authorRole: String(row['author_role']) }),
    ...(row['reply_to_message_id'] === null
      ? {}
      : { replyToMessageId: String(row['reply_to_message_id']) }),
    text: String(row['body']),
    windowId: String(row['window_id']),
  };
}

function sameMessage(row: Row, change: IndexedRecentMessageChange, sentAt: number): boolean {
  if (row['sent_at'] !== sentAt) return false;
  if (change.op === 'retract') return row['state'] === 'retracted';
  return (
    row['state'] === 'active' &&
    row['body'] === change.text &&
    row['thread_key'] === (change.threadId ?? '') &&
    row['author_id'] === (change.authorId ?? null) &&
    row['author_role'] === (change.authorRole ?? null) &&
    row['reply_to_message_id'] === (change.replyToMessageId ?? null)
  );
}

/** SQLite operations are serialized by the storage handle. */
export function createRecentMemoryStore(db: DatabaseSync): RecentMemoryStore {
  const lookupMessage = db.prepare(`SELECT * FROM memory_recent_messages
    WHERE tenant=? AND account=? AND agent=? AND source_kind=? AND connection_id=?
      AND conversation_id=? AND source_message_id=?`);
  const saveMessage = db.prepare(`INSERT INTO memory_recent_messages
    (tenant,account,agent,source_kind,connection_id,conversation_id,source_message_id,
      source_revision,sent_at,expires_at,thread_key,author_id,author_role,reply_to_message_id,
      window_id,state,body)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(tenant,account,agent,source_kind,connection_id,conversation_id,source_message_id)
    DO UPDATE SET source_revision=excluded.source_revision, thread_key=excluded.thread_key,
      author_id=excluded.author_id, author_role=excluded.author_role,
      reply_to_message_id=excluded.reply_to_message_id, window_id=excluded.window_id,
      state=excluded.state, body=excluded.body
    RETURNING id`);
  const deleteIndex = db.prepare('DELETE FROM memory_recent_fts WHERE rowid=?');
  const insertIndex = db.prepare('INSERT INTO memory_recent_fts (rowid,search_text) VALUES (?,?)');
  const findOpen =
    db.prepare(`SELECT window_id, opened_at, last_received_at FROM memory_extraction_windows
    WHERE tenant=? AND account=? AND agent=? AND source_kind=? AND connection_id=?
      AND conversation_id=? AND thread_key=? AND state='open'`);
  const openWindow = db.prepare(`INSERT INTO memory_extraction_windows
    (window_id, tenant,account,agent,source_kind,connection_id,conversation_id,thread_key,
      state,opened_at,last_received_at) VALUES (?,?,?,?,?,?,?,?,'open',?,?)`);
  const sealWindow = db.prepare(`UPDATE memory_extraction_windows
    SET state='sealed', sealed_at=? WHERE window_id=? AND state='open'`);
  const windowState =
    db.prepare(`SELECT state, opened_at, last_received_at FROM memory_extraction_windows
    WHERE window_id=?`);
  const windowSize =
    db.prepare(`SELECT COUNT(*) AS messages, COALESCE(SUM(length(body)),0) AS characters
    FROM memory_recent_messages WHERE window_id=?`);
  const deleteWindow = db.prepare('DELETE FROM memory_extraction_windows WHERE window_id=?');
  const reviseWindow = db.prepare(`UPDATE memory_extraction_windows
    SET revision=revision+1, state=?, last_received_at=?,
      sealed_at=CASE WHEN ?='sealed' THEN COALESCE(sealed_at,?) ELSE sealed_at END,
      claim_token=NULL, lease_until=NULL WHERE window_id=?`);

  function isDue(row: Row, now: number) {
    return (
      Number(row['last_received_at']) <= now - IDLE || Number(row['opened_at']) <= now - MAX_AGE
    );
  }

  function currentWindow(key: string[], now: number): string {
    const open = findOpen.get(...key);
    if (open) {
      const id = String(open['window_id']);
      if (!isDue(open, now)) return id;
      sealWindow.run(now, id);
    }
    const id = randomUUID();
    openWindow.run(id, ...key, now, now);
    return id;
  }

  function updateWindow(id: string, now: number, sourceChanged: boolean) {
    const size = windowSize.get(id)!;
    if (Number(size['messages']) === 0) {
      deleteWindow.run(id);
      return;
    }
    const window = windowState.get(id)!;
    let state = String(window['state']);
    if (state === 'open') {
      if (
        isDue(window, now) ||
        Number(size['messages']) >= WINDOW_MESSAGES ||
        Number(size['characters']) >= WINDOW_CHARACTERS
      )
        state = 'sealed';
    } else if (sourceChanged || state === 'processing') {
      state = 'sealed';
    }
    const lastReceived = sourceChanged ? now : Number(window['last_received_at']);
    reviseWindow.run(state, lastReceived, state, now, id);
  }

  return {
    async ingest(scope, input, now) {
      const { sourceKind, connectionId, conversationId } = input.conversation;
      const key = [...scopeValues(scope), sourceKind, connectionId, conversationId];
      return transaction(db, () =>
        input.messages.map((change) => {
          const { messageId, sourceRevision } = change;
          const sentAt = Date.parse(change.sentAt);
          const expiresAt = sentAt + RETENTION;
          if (expiresAt <= now) return { messageId, sourceRevision, status: 'expired' };
          const previous = lookupMessage.get(...key, messageId);
          if (previous) {
            const storedRevision = Number(previous['source_revision']);
            if (sourceRevision < storedRevision)
              return { messageId, sourceRevision, status: 'stale' };
            if (sourceRevision === storedRevision) {
              if (!sameMessage(previous, change, sentAt))
                throw new ApplicationError('conflict', 'recent_message_revision_conflict');
              return { messageId, sourceRevision, status: 'duplicate' };
            }
            if (previous['sent_at'] !== sentAt)
              throw new ApplicationError('conflict', 'recent_message_sent_at_conflict');
          }

          const upsert = change.op === 'upsert' ? change : null;
          const thread = upsert?.threadId ?? '';
          const oldWindow =
            typeof previous?.['window_id'] === 'string' ? previous['window_id'] : null;
          const windowId = upsert
            ? oldWindow && previous?.['thread_key'] === thread
              ? oldWindow
              : currentWindow([...key, thread], now)
            : null;
          const id = Number(
            saveMessage.get(
              ...key,
              messageId,
              sourceRevision,
              sentAt,
              expiresAt,
              thread,
              upsert?.authorId ?? null,
              upsert?.authorRole ?? null,
              upsert?.replyToMessageId ?? null,
              windowId,
              upsert ? 'active' : 'retracted',
              upsert?.text ?? '',
            )!['id'],
          );
          if (previous?.['state'] === 'active') deleteIndex.run(id);
          if (upsert?.searchText) insertIndex.run(id, upsert.searchText);
          if (oldWindow && oldWindow !== windowId) updateWindow(oldWindow, now, true);
          if (windowId) updateWindow(windowId, now, true);
          return { messageId, sourceRevision, status: 'applied' };
        }),
      );
    },

    async recall(scope, input, now) {
      const key = scopeValues(scope);
      if (!input.conversations.length) return [];
      const match = [...new Set(input.terms)]
        .map((term) => `"${term.replaceAll('"', '""')}"`)
        .join(' OR ');
      const lexical = match.length > 0;
      // Drive keyword recall from MATCH once instead of probing FTS for every message.
      const relation = lexical
        ? 'memory_recent_fts CROSS JOIN memory_recent_messages AS r ON r.id=memory_recent_fts.rowid CROSS JOIN allowed'
        : 'memory_recent_messages AS r JOIN allowed';
      return db
        .prepare(
          `${allowedCte}
          SELECT r.* FROM ${relation} ON ${allowedKey}
          WHERE ${lexical ? 'memory_recent_fts MATCH ? AND' : ''}
            r.tenant=? AND r.account=? AND r.agent=? AND r.state='active'
            AND r.expires_at>? AND r.sent_at>=? AND r.sent_at<?
          ORDER BY ${lexical ? 'bm25(memory_recent_fts),' : ''} r.sent_at DESC, r.id DESC LIMIT ?`,
        )
        .all(
          JSON.stringify(input.conversations),
          ...(lexical ? [match] : []),
          ...key,
          now,
          input.from,
          input.to,
          input.limit,
        )
        .map(hit);
    },

    async claim(scope, input, now) {
      const key = scopeValues(scope);
      if (!input.conversations.length) return null;
      const allowed = JSON.stringify(input.conversations);
      return transaction(db, () => {
        db.prepare(
          `${allowedCte}
          UPDATE memory_extraction_windows AS r SET state='sealed', sealed_at=?
          WHERE r.tenant=? AND r.account=? AND r.agent=? AND r.state='open'
            AND (r.last_received_at<=? OR r.opened_at<=?) AND ${allowedConversation}`,
        ).run(allowed, now, ...key, now - IDLE, now - MAX_AGE);
        const window = db
          .prepare(
            `${allowedCte}
          SELECT r.* FROM memory_extraction_windows AS r
          WHERE r.tenant=? AND r.account=? AND r.agent=?
            AND (r.state='sealed' OR (r.state='processing' AND r.lease_until<=?))
            AND ${allowedConversation}
            AND EXISTS (SELECT 1 FROM memory_recent_messages AS m
              WHERE m.window_id=r.window_id AND m.expires_at>?)
          ORDER BY r.sealed_at, r.window_id LIMIT 1`,
          )
          .get(allowed, ...key, now, now);
        if (!window) return null;
        const windowId = String(window['window_id']);
        // If a lease ended at a message's TTL, the next snapshot must get a new revision.
        const expired = db
          .prepare(
            `DELETE FROM memory_recent_messages
          WHERE window_id=? AND expires_at<=?`,
          )
          .run(windowId, now);
        if (expired.changes) updateWindow(windowId, now, false);
        const messages = db
          .prepare(
            `SELECT * FROM memory_recent_messages
          WHERE window_id=? AND expires_at>? ORDER BY sent_at, id`,
          )
          .all(windowId, now);
        const claimToken = randomUUID();
        const leaseUntil = Math.min(
          now + LEASE,
          ...messages.map((row) => Number(row['expires_at'])),
        );
        const claimed = db
          .prepare(
            `UPDATE memory_extraction_windows SET state='processing', claim_token=?, lease_until=?
          WHERE window_id=? RETURNING revision`,
          )
          .get(claimToken, leaseUntil, windowId)!;
        return {
          windowId,
          revision: Number(claimed['revision']),
          claimToken,
          leaseUntil: new Date(leaseUntil).toISOString(),
          conversation: conversation(window),
          messages: messages.map(hit),
        };
      });
    },

    async finish(scope, input, now) {
      const key = [...scopeValues(scope), input.windowId, input.revision, input.claimToken];
      transaction(db, () => {
        const update = db
          .prepare(
            `UPDATE memory_extraction_windows SET state=?, lease_until=NULL
          WHERE tenant=? AND account=? AND agent=? AND window_id=? AND revision=? AND claim_token=?
            AND state='processing' AND lease_until>?`,
          )
          .run(input.outcome, ...key, now);
        if (update.changes) return;
        const finished = db
          .prepare(
            `SELECT 1 FROM memory_extraction_windows
          WHERE tenant=? AND account=? AND agent=? AND window_id=? AND revision=? AND claim_token=?
            AND state=?`,
          )
          .get(...key, input.outcome);
        if (!finished) throw new ApplicationError('conflict', 'recent_window_claim_invalid');
      });
    },

    async prune(now, limit) {
      return transaction(db, () => {
        const deleted = db
          .prepare(
            `DELETE FROM memory_recent_messages WHERE id IN (
          SELECT id FROM memory_recent_messages WHERE expires_at<=? ORDER BY expires_at, id LIMIT ?
        ) RETURNING window_id`,
          )
          .all(now, limit);
        const changed = new Set(deleted.map((row) => row['window_id']));
        for (const id of changed) if (typeof id === 'string') updateWindow(id, now, false);
        return deleted.length;
      });
    },
  };
}
