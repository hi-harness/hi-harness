export const accountAvatarsMigration = {
  version: 32,
  name: 'account-avatars',
  sql: `CREATE TABLE account_avatars (
    tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, data_url TEXT NOT NULL,
    PRIMARY KEY (tenant_id, account_id)
  ) STRICT;`,
} as const;
