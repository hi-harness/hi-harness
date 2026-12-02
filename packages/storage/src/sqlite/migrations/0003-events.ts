export const eventsMigration = {
  version: 3,
  name: 'events',
  sql: `CREATE TABLE records (
    tenant TEXT NOT NULL, workspace TEXT NOT NULL, collection TEXT NOT NULL,
    id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (tenant, workspace, collection, id)
  ) STRICT;`,
} as const;
