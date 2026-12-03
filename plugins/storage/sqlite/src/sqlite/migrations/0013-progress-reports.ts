/**
 * Keep published reports in progress and move unpublished rows to progress_legacy.
 * Require subject and remove published, conversation_id, and migrated goal-updates records.
 */
export const progressReportsMigration = {
  version: 13,
  name: 'progress-reports',
  sql: `CREATE TABLE progress_legacy AS SELECT * FROM progress WHERE published = 0;
  CREATE INDEX progress_legacy_subject ON progress_legacy(subject_type, subject_id, recorded_at DESC, progress_id DESC);
  CREATE TABLE progress_next (
    seq INTEGER PRIMARY KEY,
    progress_id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    content TEXT NOT NULL,
    card_json TEXT,
    evidence_refs TEXT NOT NULL,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
    actor_id TEXT NOT NULL,
    run_id TEXT,
    recorded_at TEXT NOT NULL
  ) STRICT;
  INSERT INTO progress_next SELECT seq, progress_id, tenant_id, account_id, agent_id, owner_id,
    subject_type, subject_id, operation_id, summary, content, card_json, evidence_refs,
    actor_type, actor_id, run_id, recorded_at
  FROM progress WHERE published = 1;
  DROP TABLE progress;
  ALTER TABLE progress_next RENAME TO progress;
  CREATE UNIQUE INDEX progress_op ON progress(tenant_id, account_id, agent_id, operation_id);
  CREATE INDEX progress_feed ON progress(tenant_id, account_id, agent_id, owner_id, seq DESC);
  CREATE INDEX progress_subject ON progress(subject_type, subject_id, seq DESC);
  CREATE INDEX progress_window ON progress(subject_type, subject_id, recorded_at DESC, progress_id DESC);
  DELETE FROM records WHERE collection IN ('goal-updates', 'goal-update-operations');`,
} as const;
