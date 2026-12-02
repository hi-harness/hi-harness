export const externalAccountsMigration = {
  version: 7,
  name: 'external-accounts',
  // Rebuild the referencing session table in the same transaction to preserve existing logins.
  sql: `CREATE TABLE accounts_v7 (
    tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE, password_hash TEXT, created_at TEXT NOT NULL,
    external_provider TEXT, external_subject TEXT,
    PRIMARY KEY (tenant_id, account_id),
    UNIQUE (external_provider, external_subject),
    CHECK ((password_hash IS NOT NULL AND external_provider IS NULL AND external_subject IS NULL)
      OR (password_hash IS NULL AND external_provider IS NOT NULL AND external_subject IS NOT NULL))
  ) STRICT;
  INSERT INTO accounts_v7 (tenant_id, account_id, username, password_hash, created_at)
    SELECT tenant_id, account_id, username, password_hash, created_at FROM accounts;
  CREATE TABLE account_sessions_v7 (
    token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    FOREIGN KEY (tenant_id, account_id) REFERENCES accounts_v7(tenant_id, account_id)
  ) STRICT;
  INSERT INTO account_sessions_v7 SELECT * FROM account_sessions;
  DROP TABLE account_sessions;
  DROP TABLE accounts;
  ALTER TABLE accounts_v7 RENAME TO accounts;
  ALTER TABLE account_sessions_v7 RENAME TO account_sessions;
  CREATE INDEX account_sessions_expiry ON account_sessions(expires_at);`,
} as const;
