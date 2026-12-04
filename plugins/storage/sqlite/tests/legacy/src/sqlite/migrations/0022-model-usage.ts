export const modelUsageMigration = {
  version: 22,
  name: 'model-usage',
  sql: `
    CREATE TABLE model_usage (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      id TEXT NOT NULL, occurred_at TEXT NOT NULL, sequence INTEGER NOT NULL,
      scenario TEXT NOT NULL, session_id TEXT NOT NULL, title TEXT NOT NULL,
      model TEXT, provider TEXT,
      input_tokens INTEGER CHECK(input_tokens >= 0),
      output_tokens INTEGER CHECK(output_tokens >= 0),
      cache_read_tokens INTEGER CHECK(cache_read_tokens >= 0),
      cache_write_tokens INTEGER CHECK(cache_write_tokens >= 0),
      reasoning_tokens INTEGER CHECK(reasoning_tokens >= 0),
      PRIMARY KEY(tenant, account, agent, id)
    ) STRICT;
    CREATE INDEX model_usage_scope_time ON model_usage(tenant, account, agent, occurred_at);
  `,
} as const;
