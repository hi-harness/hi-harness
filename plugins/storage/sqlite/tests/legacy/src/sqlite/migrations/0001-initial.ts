/** Keep released migrations stable by appending schema changes. The first migration creates the ledger. */
export const initialMigration = {
  version: 1,
  name: 'initial',
  sql: `CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT;`,
} as const;
