import { beginTransaction } from '@hh/sqlite-replication';
import { scopeValues } from './scope.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { ApplicationError, type GoalProgress } from '@hh/contracts';
import type { GoalProgressStore } from '@hh/storage';

type Row = Record<string, SQLOutputValue>;

function fromRow(row: Row, legacy = false): GoalProgress {
  return {
    progressId: String(row['progress_id']),
    subject: { type: 'goal', id: String(row['subject_id']) },
    summary: String(row['summary']),
    content: String(row['content']),
    recordedAt: String(row['recorded_at']),
    actor: {
      type: row['actor_type'] as GoalProgress['actor']['type'],
      id: String(row['actor_id']),
    },
    ...(row['run_id'] === null ? {} : { runId: String(row['run_id']) }),
    evidenceRefs: JSON.parse(String(row['evidence_refs'])),
    ...(row['card_json'] === null ? {} : { card: JSON.parse(String(row['card_json'])) }),
    ...(legacy ? { legacy: true as const } : {}),
    ...(row['subject_title'] === undefined || row['subject_title'] === null
      ? {}
      : { subjectTitle: String(row['subject_title']) }),
  };
}

const scopeWhere = 'p.tenant_id = ? AND p.account_id = ? AND p.agent_id = ?';
const subjectWhere = 'p.subject_type = ? AND p.subject_id = ?';

export function createGoalProgressStore(database: DatabaseSync): GoalProgressStore {
  return {
    async append(scope, input, quota) {
      const owner = database
        .prepare(
          'SELECT owner_principal_id FROM goals WHERE tenant_id = ? AND account_id = ? AND agent_id = ? AND goal_id = ?',
        )
        .get(...scopeValues(scope), input.subject.id);
      if (!owner) return { status: 'not_found' };
      // Check the quota in the write transaction so concurrent publications cannot exceed it.
      const transactionScope = beginTransaction(database);
      try {
        const existing = database
          .prepare(`SELECT * FROM progress p WHERE ${scopeWhere} AND p.operation_id = ?`)
          .get(...scopeValues(scope), input.operationId);
        const used = count(database, scope, input.subject, quota?.since);
        if (existing) {
          transactionScope.commit();
          return { status: 'duplicate', progress: fromRow(existing), used };
        }
        if (quota && used >= quota.limit) {
          transactionScope.commit();
          return { status: 'quota_exceeded', used };
        }
        const id = randomUUID();
        database
          .prepare(
            `INSERT INTO progress
          (progress_id, tenant_id, account_id, agent_id, owner_id, subject_type, subject_id,
           operation_id, summary, content, card_json, evidence_refs, actor_type, actor_id, run_id,
           recorded_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            ...scopeValues(scope),
            String(owner['owner_principal_id']),
            input.subject.type,
            input.subject.id,
            input.operationId,
            input.summary,
            input.content,
            input.card === undefined ? null : JSON.stringify(input.card),
            JSON.stringify(input.evidenceRefs ?? []),
            input.actor.type,
            input.actor.id,
            input.runId ?? null,
            new Date().toISOString(),
          );
        const row = database
          .prepare(`SELECT * FROM progress p WHERE ${scopeWhere} AND p.operation_id = ?`)
          .get(...scopeValues(scope), input.operationId);
        transactionScope.commit();
        return { status: 'created', progress: fromRow(row!), used: used + 1 };
      } catch (error) {
        transactionScope.rollback();
        throw error;
      }
    },
    async list(scope, subject, query) {
      return page(database, 'progress', scope, subjectWhere, [subject.type, subject.id], query);
    },
    async timeline(scope, subject, query) {
      return timeline(database, scope, subject, query);
    },
    async feed(scope, ownerId, query) {
      return page(database, 'progress', scope, 'p.owner_id = ?', [ownerId], query, true);
    },
    async countSince(scope, subject, since) {
      return count(database, scope, subject, since);
    },
  };
}

function parseCursor(value: string): number {
  let cursor: unknown;
  try {
    cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid progress cursor');
  }
  if (!Array.isArray(cursor) || cursor.length !== 1 || !Number.isSafeInteger(cursor[0]))
    throw new ApplicationError('invalid_request', 'Invalid progress cursor');
  return cursor[0];
}

function page(
  database: DatabaseSync,
  table: 'progress' | 'progress_legacy',
  scope: Parameters<typeof scopeValues>[0],
  condition: string,
  conditionValues: readonly string[],
  query: { limit: number; cursor?: string },
  withTitle = false,
): { items: GoalProgress[]; nextCursor?: string } {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100)
    throw new RangeError('Progress list limit must be between 1 and 100');
  const seq = query.cursor === undefined ? null : parseCursor(query.cursor);
  const select = withTitle
    ? `SELECT p.*, g.title AS subject_title FROM ${table} p
       LEFT JOIN goals g ON p.subject_type = 'goal' AND g.goal_id = p.subject_id`
    : `SELECT * FROM ${table} p`;
  const cursorCondition = seq === null ? '' : ' AND p.seq < ?';
  const rows = database
    .prepare(
      `${select} WHERE ${scopeWhere} AND ${condition}${cursorCondition} ORDER BY p.seq DESC LIMIT ?`,
    )
    .all(
      ...scopeValues(scope),
      ...conditionValues,
      ...(seq === null ? [] : [seq]),
      query.limit + 1,
    );
  const items = rows.slice(0, query.limit).map((row) => fromRow(row, table === 'progress_legacy'));
  const lastSeq = rows[Math.min(rows.length, query.limit) - 1]?.['seq'];
  return rows.length > query.limit && typeof lastSeq === 'number'
    ? { items, nextCursor: Buffer.from(JSON.stringify([lastSeq])).toString('base64url') }
    : { items };
}

function count(
  database: DatabaseSync,
  scope: Parameters<typeof scopeValues>[0],
  subject: GoalProgress['subject'],
  since?: string,
): number {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS count FROM progress p WHERE ${scopeWhere} AND ${subjectWhere}
       AND p.recorded_at >= ?`,
    )
    .get(...scopeValues(scope), subject.type, subject.id, since ?? '');
  return Number(row?.['count'] ?? 0);
}

/** Merge published and legacy reports in descending (recorded_at, progress_id) order. */
function timeline(
  database: DatabaseSync,
  scope: Parameters<typeof scopeValues>[0],
  subject: GoalProgress['subject'],
  query: { limit: number; cursor?: string },
): { items: GoalProgress[]; nextCursor?: string } {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100)
    throw new RangeError('Progress list limit must be between 1 and 100');
  let after: [string, string] | undefined;
  if (query.cursor !== undefined) {
    try {
      const value = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      if (!Array.isArray(value) || value.length !== 2 || value.some((v) => typeof v !== 'string'))
        throw new Error('shape');
      after = [value[0], value[1]];
    } catch {
      throw new ApplicationError('invalid_request', 'Invalid progress cursor');
    }
  }
  const columns =
    'seq, progress_id, tenant_id, account_id, agent_id, owner_id, subject_type, subject_id, ' +
    'operation_id, summary, content, card_json, evidence_refs, actor_type, actor_id, run_id, recorded_at';
  // Read limit + 1 indexed rows from each side before merging to avoid sorting the full timeline.
  const side = (table: string, legacy: number) =>
    `SELECT * FROM (SELECT ${columns}, ${legacy} AS is_legacy FROM ${table} p
     WHERE ${scopeWhere} AND ${subjectWhere}${after ? ' AND (p.recorded_at, p.progress_id) < (?, ?)' : ''}
     ORDER BY p.recorded_at DESC, p.progress_id DESC LIMIT ?)`;
  const values = [
    ...scopeValues(scope),
    subject.type,
    subject.id,
    ...(after ?? []),
    query.limit + 1,
  ];
  const rows = database
    .prepare(
      `${side('progress', 0)} UNION ALL ${side('progress_legacy', 1)}
       ORDER BY recorded_at DESC, progress_id DESC LIMIT ?`,
    )
    .all(...values, ...values, query.limit + 1);
  const items = rows.slice(0, query.limit).map((row) => fromRow(row, row['is_legacy'] === 1));
  const last = rows[query.limit - 1];
  return rows.length > query.limit && last
    ? {
        items,
        nextCursor: Buffer.from(
          JSON.stringify([String(last['recorded_at']), String(last['progress_id'])]),
        ).toString('base64url'),
      }
    : { items };
}
