export const modelUsageSourceMigration = {
  version: 30,
  name: 'model-usage-source',
  sql: `
    ALTER TABLE model_usage ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown'
      CHECK(source IN ('user', 'background', 'unknown'));
    CREATE INDEX model_usage_account_source_time ON model_usage(tenant, account, source, occurred_at);
  `,
} as const;
