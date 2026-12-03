export const promptObservationMigration = {
  version: 33,
  name: 'prompt-observation',
  sql: `
    CREATE TABLE prompt_capture_enabled (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, principal TEXT NOT NULL,
      enabled_at TEXT NOT NULL,
      PRIMARY KEY(tenant, account, agent, principal)
    ) STRICT;
    CREATE TABLE prompt_captures (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, principal TEXT NOT NULL,
      id TEXT NOT NULL PRIMARY KEY, observation_id TEXT NOT NULL,
      captured_at TEXT NOT NULL, source TEXT NOT NULL, sections TEXT NOT NULL,
      body BLOB NOT NULL
    ) STRICT;
    CREATE INDEX prompt_captures_scope ON prompt_captures(tenant, account, agent, principal, observation_id);
    CREATE INDEX prompt_captures_time ON prompt_captures(captured_at);
  `,
} as const;
