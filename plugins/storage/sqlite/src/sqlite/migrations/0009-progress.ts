/** The progress table replaces goal_progress. A null subject means unassigned progress. */
export const progressMigration = {
  version: 9,
  name: 'progress',
  sql: `CREATE TABLE progress (
    seq INTEGER PRIMARY KEY,
    progress_id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    subject_type TEXT,
    subject_id TEXT,
    operation_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    content TEXT NOT NULL,
    card_json TEXT,
    evidence_refs TEXT NOT NULL,
    notify_main INTEGER NOT NULL,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
    actor_id TEXT NOT NULL,
    run_id TEXT,
    conversation_id TEXT,
    recorded_at TEXT NOT NULL,
    CHECK ((subject_type IS NULL) = (subject_id IS NULL))
  ) STRICT;
  CREATE UNIQUE INDEX progress_op ON progress(tenant_id, account_id, agent_id, operation_id);
  CREATE INDEX progress_feed ON progress(tenant_id, account_id, agent_id, owner_id, seq DESC);
  CREATE INDEX progress_subject ON progress(subject_type, subject_id, seq DESC) WHERE subject_id IS NOT NULL;
  INSERT INTO progress (
    progress_id, tenant_id, account_id, agent_id, owner_id, subject_type, subject_id,
    operation_id, summary, content, evidence_refs, notify_main, actor_type, actor_id, run_id, recorded_at)
  SELECT p.progress_id, g.tenant_id, g.account_id, g.agent_id, g.owner_principal_id, 'goal', p.goal_id,
    p.operation_id, p.summary, p.content, p.evidence_refs, 0, p.actor_type, p.actor_id, p.run_id, p.recorded_at
  FROM goal_progress p JOIN goals g ON g.goal_id = p.goal_id
  ORDER BY p.recorded_at, p.progress_id;
  DROP TABLE goal_progress;`,
} as const;
