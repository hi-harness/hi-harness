import type { DatabaseSync } from 'node:sqlite';
import { baselineObjects } from './schema-baseline.js';

export const sqliteV2SchemaVersion = 1;

export const sqliteV2AgentDomains = ['core', 'events', 'conversations', 'stats', 'memory'] as const;
export type SqliteV2AgentDomain = (typeof sqliteV2AgentDomains)[number];
export type SqliteV2Domain = 'shared' | SqliteV2AgentDomain;

export const sqliteV2Files = {
  shared: { name: 'shared.sqlite', recordTable: 'account_records' },
  core: { name: 'pa.sqlite', recordTable: 'pa_core_records' },
  events: { name: 'events.sqlite', recordTable: 'event_records' },
  conversations: { name: 'conversations.sqlite', recordTable: 'conversation_records' },
  stats: { name: 'stats.sqlite', recordTable: 'usage_records' },
  memory: { name: 'memory.sqlite', recordTable: 'memory_records' },
} as const satisfies Record<SqliteV2Domain, { name: string; recordTable: string }>;

const sharedObjects = [
  {
    name: 'storage_metadata',
    sql: `CREATE TABLE storage_metadata (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      created_at TEXT NOT NULL,
      allocation_id TEXT NOT NULL
    ) STRICT`,
  },
  {
    name: 'hh_storage_v2_agents',
    sql: `CREATE TABLE hh_storage_v2_agents (
      tenant TEXT NOT NULL,
      account TEXT NOT NULL,
      agent TEXT NOT NULL,
      file_keys TEXT CHECK (file_keys IS NULL OR json_valid(file_keys)),
      PRIMARY KEY (tenant, account, agent)
    ) STRICT`,
  },
] as const;

function schemaObjects(domain: SqliteV2Domain): readonly { name: string; sql: string }[] {
  const records = sqliteV2Files[domain].recordTable;
  return [
    {
      name: records,
      sql: `CREATE TABLE ${records} (
        tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
        collection TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(tenant,account,agent,collection,id)
      ) STRICT`,
    },
    ...baselineObjects[domain],
    ...(domain === 'shared' ? sharedObjects : []),
  ];
}

function userVersion(database: DatabaseSync) {
  return Number(database.prepare('PRAGMA main.user_version').get()?.user_version);
}

export function checkSqliteV2Schema(database: DatabaseSync, domain: SqliteV2Domain): void {
  if (userVersion(database) !== sqliteV2SchemaVersion)
    throw new Error(`Unsupported SQLite v2 schema version for ${domain}`);
  const definition = database.prepare('SELECT sql FROM main.sqlite_schema WHERE name = ?');
  for (const object of schemaObjects(domain)) {
    if (definition.get(object.name)?.sql !== object.sql)
      throw new Error(`Invalid SQLite v2 ${domain} schema object: ${object.name}`);
  }
}

/** Only an operation-owned file can enter with schema version zero. */
export function initializeSqliteV2Schema(
  database: DatabaseSync,
  domain: SqliteV2Domain,
  allocationId: string,
): void {
  if (userVersion(database) !== 0) {
    checkSqliteV2Schema(database, domain);
    return;
  }
  database.exec('BEGIN IMMEDIATE');
  try {
    if (database.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get())
      throw new Error(`Unversioned SQLite v2 ${domain} file is not empty`);
    for (const object of schemaObjects(domain)) database.exec(object.sql);
    if (domain === 'shared') {
      const timestamp = new Date().toISOString();
      database
        .prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)')
        .run(sqliteV2SchemaVersion, 'split_layout', timestamp);
      database
        .prepare('INSERT INTO storage_metadata VALUES (1, ?, ?)')
        .run(timestamp, allocationId);
    }
    database.exec(`PRAGMA main.user_version = ${sqliteV2SchemaVersion}`);
    checkSqliteV2Schema(database, domain);
    database.exec('COMMIT');
  } catch (error) {
    if (database.isTransaction) database.exec('ROLLBACK');
    throw error;
  }
}
