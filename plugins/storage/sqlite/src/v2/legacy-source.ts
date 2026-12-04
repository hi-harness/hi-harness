import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { DataScope } from '@hh/contracts';

export const migrationRowId = '__hh_storage_rowid__';

export type MigrationCell =
  | readonly ['null', null]
  | readonly ['integer', bigint]
  | readonly ['real', number]
  | readonly ['text' | 'blob', Uint8Array];

export type LegacyRecordSelection = 'business' | 'event_batches' | 'event_requests';

const indexParents = {
  memory_fts: ['memory_chunks', 'rowid'],
  memory_recent_fts: ['memory_recent_messages', 'id'],
  memory_recent_jsonl_fts: ['memory_recent_jsonl_chunks', 'row_id'],
} as const;

export function sqliteIdentifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

export interface MigrationFields {
  readonly columns: readonly string[];
  readonly keys: readonly string[];
}

export interface LegacyMigrationRow {
  readonly cells: readonly MigrationCell[];
  readonly indexScope?: DataScope;
}

export interface SqliteV1MigrationReader {
  readonly schemaVersion: 34 | 35;
  readonly tables: readonly string[];
  fields(table: string): MigrationFields;
  rows(table: string, selection?: LegacyRecordSelection): Iterable<LegacyMigrationRow>;
  goalScope(goalId: string): DataScope;
}

export function migrationFields(
  database: DatabaseSync,
  table: string,
  withoutRowId?: boolean,
): MigrationFields {
  const fields = database
    .prepare('SELECT name, pk FROM pragma_table_xinfo(?, ?) WHERE hidden=0 ORDER BY cid')
    .all(table, 'main');
  if (
    !fields.length ||
    fields.some(({ name }) => typeof name !== 'string' || name === migrationRowId)
  )
    throw new Error('storage_v2_migration_invalid_columns: ' + table);
  const names = fields.map(({ name }) => name as string);
  withoutRowId ??=
    database.prepare("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?").get(table)
      ?.wr === 1;
  if (!withoutRowId) return { columns: [migrationRowId, ...names], keys: [migrationRowId] };
  const keys = fields
    .filter(({ pk }) => typeof pk === 'number' && pk > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map(({ name }) => name as string);
  if (!keys.length) throw new Error('storage_v2_migration_missing_primary_key: ' + table);
  return { columns: names, keys };
}

export function columnSql(name: string, alias?: string): string {
  const field = name === migrationRowId ? 'rowid' : sqliteIdentifier(name);
  return alias ? alias + '.' + field : field;
}

function projection(columns: readonly string[], alias?: string): string {
  return columns
    .map((name, index) => {
      const field = columnSql(name, alias);
      return (
        'typeof(' +
        field +
        ') AS kind_' +
        index +
        ', CASE typeof(' +
        field +
        ") WHEN 'text' THEN CAST(" +
        field +
        ' AS BLOB) ELSE ' +
        field +
        ' END AS value_' +
        index
      );
    })
    .join(', ');
}

function fieldValue(row: Readonly<Record<string, SQLOutputValue>>, index: number): MigrationCell {
  const kind = row['kind_' + index];
  const value = row['value_' + index];
  if (kind === 'null' && value === null) return [kind, value];
  if (kind === 'integer' && typeof value === 'bigint') return [kind, value];
  if (kind === 'real' && typeof value === 'number') return [kind, value];
  if ((kind === 'text' || kind === 'blob') && value instanceof Uint8Array) return [kind, value];
  throw new Error('storage_v2_migration_unsupported_cell');
}

export function recordsSelectionSql(selection?: LegacyRecordSelection): string {
  if (!selection) return '';
  if (selection === 'business')
    return " WHERE collection NOT IN ('event_batches', 'event_requests')";
  // The closed union constrains these literals to named migration partitions.
  if (selection === 'event_batches') return " WHERE collection = 'event_batches'";
  if (selection === 'event_requests') return " WHERE collection = 'event_requests'";
  throw new Error('storage_v2_migration_invalid_selection');
}

export function* readMigrationRows(
  database: DatabaseSync,
  table: string,
  fields: MigrationFields,
  selection?: LegacyRecordSelection,
): Iterable<LegacyMigrationRow> {
  const parent = indexParents[table as keyof typeof indexParents];
  const indexed = parent && Object.hasOwn(indexParents, table);
  const source = 'main.' + sqliteIdentifier(table);
  const qualifier = indexed ? 'fts' : undefined;
  const sql =
    'SELECT ' +
    projection(fields.columns, qualifier) +
    (indexed
      ? ', p.tenant AS migration_tenant, p.account AS migration_account, p.agent AS migration_agent' +
        ' FROM ' +
        source +
        ' AS fts LEFT JOIN main.' +
        sqliteIdentifier(parent[0]) +
        ' AS p ON p.' +
        sqliteIdentifier(parent[1]) +
        ' = fts.rowid'
      : ' FROM ' + source + recordsSelectionSql(selection)) +
    ' ORDER BY ' +
    fields.keys.map((key) => columnSql(key, qualifier)).join(', ');
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  for (const row of statement.iterate()) {
    yield {
      cells: fields.columns.map((_, index) => fieldValue(row, index)),
      ...(indexed && {
        indexScope: scope(row.migration_tenant, row.migration_account, row.migration_agent),
      }),
    };
  }
}

function scope(tenantId: unknown, accountId: unknown, agentId: unknown): DataScope {
  if (
    typeof tenantId !== 'string' ||
    tenantId.length === 0 ||
    typeof accountId !== 'string' ||
    accountId.length === 0 ||
    typeof agentId !== 'string' ||
    agentId.length === 0
  )
    throw new Error('storage_v2_migration_missing_pa_scope');
  return { tenantId, accountId, agentId };
}

/** Open-data reader shared by the logical adapter and an independent file importer. */
export function sqliteV1MigrationReader(database: DatabaseSync): SqliteV1MigrationReader {
  const schemaVersion = Number(database.prepare('PRAGMA main.user_version').get()?.user_version);
  if (schemaVersion !== 34 && schemaVersion !== 35)
    throw new Error('storage_v2_migration_unsupported_source_schema');
  if (database.prepare('PRAGMA main.encoding').get()?.encoding !== 'UTF-8')
    throw new Error('storage_v2_migration_unsupported_source_encoding');
  const inventory = database
    .prepare(
      "SELECT name, wr FROM pragma_table_list WHERE schema='main' AND type IN ('table','virtual') ORDER BY name",
    )
    .all();
  const fields = new Map<string, MigrationFields>();
  for (const { name, wr } of inventory) {
    if (typeof name !== 'string') throw new Error('storage_v2_migration_invalid_source_table');
    if (
      name === 'schema_migrations' ||
      name.startsWith('hh_storage_') ||
      (name.startsWith('sqlite_') && name !== 'sqlite_sequence')
    )
      continue;
    fields.set(name, migrationFields(database, name, wr === 1));
  }
  const goal = database.prepare(
    'SELECT tenant_id, account_id, agent_id FROM main.goals WHERE goal_id=?',
  );
  function getFields(table: string): MigrationFields {
    const value = fields.get(table);
    if (!value) throw new Error('storage_v2_migration_unknown_dataset: ' + table);
    return value;
  }
  return {
    schemaVersion,
    tables: [...fields.keys()],
    fields: getFields,
    rows: (table, selection) => readMigrationRows(database, table, getFields(table), selection),
    goalScope(goalId) {
      const row = goal.get(goalId);
      return scope(row?.tenant_id, row?.account_id, row?.agent_id);
    },
  };
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function migrationText(cell: MigrationCell | undefined): string {
  if (cell?.[0] !== 'text') throw new Error('storage_v2_migration_invalid_text');
  return utf8.decode(cell[1]);
}
