export const localGuestMigration = {
  version: 35,
  name: 'local-guest',
  sql: `CREATE TABLE local_guest_spaces (
    tenant_id TEXT PRIMARY KEY, account_id TEXT NOT NULL
  ) STRICT;`,
} as const;
