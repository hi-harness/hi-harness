import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Move the legacy goal-updates collection into the progress table.
 * Keep update IDs for read markers and operation IDs for idempotent retries.
 * Mark legacy user-visible reports with notify_main=1 so the reports filter includes them.
 * Count and skip rows without a matching Goal, keeping the legacy collection read-only.
 */
export const goalUpdatesMigration = {
  version: 10,
  name: 'goal-updates-to-progress',
  sql: '',
  apply(db: DatabaseSync) {
    const rows = db
      .prepare(
        "SELECT tenant, account, agent, value FROM records WHERE collection = 'goal-updates'",
      )
      .all();
    const insert = db.prepare(`INSERT INTO progress (
      progress_id, tenant_id, account_id, agent_id, owner_id, subject_type, subject_id,
      operation_id, summary, content, card_json, evidence_refs, notify_main,
      actor_type, actor_id, run_id, conversation_id, recorded_at)
      SELECT ?, ?, ?, ?, g.owner_principal_id, 'goal', g.goal_id, ?, ?, ?, ?, ?, ?, 'agent',
        g.owner_principal_id, ?, ?, ?
      FROM goals g WHERE g.goal_id = ?
      ON CONFLICT(tenant_id, account_id, agent_id, operation_id) DO NOTHING`);
    let skipped = 0;
    for (const row of rows) {
      const value = JSON.parse(String(row['value'])) as { update?: Record<string, unknown> };
      const update = value.update;
      if (!update || typeof update['goalId'] !== 'string') {
        skipped += 1;
        continue;
      }
      const operationId =
        typeof update['updateId'] === 'string'
          ? createHash('sha256').update(String(update['updateId'])).digest('hex')
          : String(row['id'] ?? '');
      const result = insert.run(
        String(update['updateId']),
        String(row['tenant']),
        String(row['account']),
        String(row['agent']),
        operationId,
        String(update['title'] ?? ''),
        String(update['content'] ?? ''),
        update['card'] === undefined ? null : JSON.stringify(update['card']),
        JSON.stringify(update['evidenceRefs'] ?? []),
        1,
        update['runId'] === undefined ? null : String(update['runId']),
        update['conversationId'] === undefined ? null : String(update['conversationId']),
        String(update['publishedAt'] ?? new Date().toISOString()),
        String(update['goalId']),
      );
      if (result.changes === 0) skipped += 1;
    }
    if (skipped)
      console.warn(`[storage] goal-updates migration skipped ${skipped} records without a Goal`);
  },
} as const;
