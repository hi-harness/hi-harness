export const accountsMigration = {
  version: 5,
  name: 'accounts',
  sql: `CREATE TABLE accounts (
    tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, account_id)
  ) STRICT;
  CREATE TABLE account_sessions (
    token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    FOREIGN KEY (tenant_id, account_id) REFERENCES accounts(tenant_id, account_id)
  ) STRICT;
  CREATE INDEX account_sessions_expiry ON account_sessions(expires_at);`,
} as const;
