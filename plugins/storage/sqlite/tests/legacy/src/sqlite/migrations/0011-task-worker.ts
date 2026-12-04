import type { DatabaseSync } from 'node:sqlite';

/**
 * Track each task worker and whether a Goal or conversation owns it. Rebuild tasks to relax NOT NULL.
 * Assign legacy tasks to their Goal and the agent worker. Copy their principals from the Goal.
 */
export const taskWorkerMigration = {
  version: 11,
  name: 'task-worker',
  sql: '',
  apply(db: DatabaseSync) {
    db.exec(`CREATE TABLE tasks_next (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      goal_id TEXT REFERENCES goals(goal_id),
      conversation_id TEXT,
      worker TEXT NOT NULL CHECK (worker IN ('human', 'agent')),
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      done_when TEXT NOT NULL,
      depends_on TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'done')),
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK ((goal_id IS NULL) <> (conversation_id IS NULL))
    ) STRICT;
    INSERT INTO tasks_next SELECT t.task_id, g.tenant_id, g.account_id, g.agent_id, t.goal_id, NULL,
      'agent', t.title, t.description, t.done_when, t.depends_on, t.state, t.revision,
      t.created_at, t.updated_at
    FROM tasks t JOIN goals g ON g.goal_id = t.goal_id;
    DROP TABLE tasks;
    ALTER TABLE tasks_next RENAME TO tasks;
    CREATE INDEX tasks_goal_id ON tasks(goal_id, task_id);
    CREATE INDEX tasks_conversation_id ON tasks(conversation_id, task_id);
    CREATE INDEX tasks_scope_state ON tasks(tenant_id, account_id, agent_id, state, worker);`);
  },
} as const;
