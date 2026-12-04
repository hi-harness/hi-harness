export const accountProfilesMigration = {
  version: 6,
  name: 'account-profiles',
  // Configured local accounts also have profiles without a password account row.
  sql: `CREATE TABLE account_profiles (
    tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, display_name TEXT NOT NULL,
    PRIMARY KEY (tenant_id, account_id)
  ) STRICT;`,
} as const;
