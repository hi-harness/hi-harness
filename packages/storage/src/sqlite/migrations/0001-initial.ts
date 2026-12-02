/** 已发布后不修改；Schema 变化追加新的迁移。首版仅建立迁移账本。 */
export const initialMigration = {
  version: 1,
  name: 'initial',
  sql: `CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT;`,
} as const;
