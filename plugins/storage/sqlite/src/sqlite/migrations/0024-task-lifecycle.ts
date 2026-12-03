/** Keep historical states; ownership cannot tell us whether work has started. */
export const taskLifecycleMigration = {
  version: 24,
  name: 'task-lifecycle',
  sql: `CREATE TABLE tasks_next (
    task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    goal_id TEXT REFERENCES goals(goal_id), conversation_id TEXT,
    worker TEXT NOT NULL CHECK(worker IN ('human','agent')),
    title TEXT NOT NULL, description TEXT NOT NULL, done_when TEXT NOT NULL, depends_on TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','in_progress','awaiting_confirmation','done','closed')),
    revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    check_at TEXT, due_at TEXT, confirmation TEXT,
    CHECK ((goal_id IS NULL) <> (conversation_id IS NULL)),
    CHECK ((state = 'awaiting_confirmation') = (confirmation IS NOT NULL)),
    CHECK (state <> 'awaiting_confirmation' OR worker = 'agent')
  ) STRICT;
  INSERT INTO tasks_next SELECT * FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_next RENAME TO tasks;
  CREATE INDEX tasks_goal_id ON tasks(goal_id,task_id);
  CREATE INDEX tasks_conversation_id ON tasks(conversation_id,task_id);
  CREATE INDEX tasks_scope_state ON tasks(tenant_id,account_id,agent_id,state,worker);`,
} as const;
