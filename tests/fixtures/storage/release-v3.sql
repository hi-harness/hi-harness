-- Frozen release-1.0 schema at 5dff8754; migration input, not the current schema.
CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT;
INSERT INTO schema_migrations VALUES (1, 'initial', '2026-10-30T00:00:00Z');
CREATE TABLE goals (
    goal_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL DEFAULT 'default',
    workspace_id TEXT NOT NULL,
    owner_principal_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    domain TEXT DEFAULT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('outcome', 'ongoing')),
    home_conversation_id TEXT NOT NULL,
    done_when TEXT NOT NULL,
    rules_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'achieved', 'cancelled')),
    revision INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX goals_scope_id ON goals(tenant_id, workspace_id, goal_id);
  CREATE TABLE goal_sessions (
    goal_id TEXT PRIMARY KEY REFERENCES goals(goal_id),
    goal_session_id TEXT NOT NULL UNIQUE,
    plan_version INTEGER NOT NULL,
    checkpoint_version INTEGER NOT NULL,
    current_round_id TEXT,
    pending_event_ids TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('idle', 'planning', 'running', 'waiting', 'paused'))
  ) STRICT;
  CREATE TABLE tasks (
    task_id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(goal_id),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    done_when TEXT NOT NULL,
    depends_on TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'done')),
    revision INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX tasks_goal_id ON tasks(goal_id, task_id);
  CREATE TABLE goal_progress (
    progress_id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(goal_id),
    operation_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    content TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
    actor_id TEXT NOT NULL,
    run_id TEXT,
    evidence_refs TEXT NOT NULL,
    UNIQUE (goal_id, operation_id)
  ) STRICT;
  CREATE INDEX goal_progress_history ON goal_progress(goal_id, recorded_at, progress_id);
INSERT INTO schema_migrations VALUES (2, 'goals', '2026-10-30T00:00:00Z');
CREATE TABLE records (
    tenant TEXT NOT NULL, workspace TEXT NOT NULL, collection TEXT NOT NULL,
    id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (tenant, workspace, collection, id)
  ) STRICT;
INSERT INTO schema_migrations VALUES (3, 'events', '2026-10-30T00:00:00Z');
PRAGMA user_version = 3;
