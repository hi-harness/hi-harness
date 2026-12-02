import type { DatabaseSync } from 'node:sqlite';

/**
 * Task 归属改为 Goal 或会话二选一，并记录由谁驱动。SQLite 不能放宽 NOT NULL，重建 tasks 后回填。
 * 已有任务都归属 Goal、由 Agent 推进；主体从所属 Goal 复制，用于跨归属检索与隔离。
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
