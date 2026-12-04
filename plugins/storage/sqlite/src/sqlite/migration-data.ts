import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { setImmediate as yieldToRuntime } from 'node:timers/promises';
import { TextDecoder } from 'node:util';
import type { StorageMigrationFingerprint, StorageMigrationRow } from '@hh/storage/migration';

type Schema = 'main' | 'migration_snapshot' | 'migration_target';

interface Column {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly pk: number;
  readonly hidden: number;
}

interface Table {
  readonly name: string;
  readonly kind: 'table' | 'virtual';
  readonly rowId: string | undefined;
  readonly strict: number;
  readonly columns: readonly Column[];
}

type Cell =
  | readonly [storageClass: 'null', value: null]
  | readonly [storageClass: 'integer', value: bigint]
  | readonly [storageClass: 'real', value: number]
  | readonly [storageClass: 'text' | 'blob', value: Uint8Array];

const rowIdField = '__hh_storage_rowid__';
const restoreBatchRows = 256;
const fingerprintBatchRows = 64;
const deferredDiagnosticIndexes = new Set([
  'records_diagnostic_decision_time',
  'records_diagnostic_run_time',
]);

function identifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

function qualified(schema: Schema, name: string): string {
  return schema + '.' + identifier(name);
}

function migrationTables(
  database: DatabaseSync,
  schema: Schema,
  excludedTables: readonly string[] = [],
): Table[] {
  const tables = database
    .prepare(
      'SELECT name, type AS kind, wr, strict FROM pragma_table_list WHERE schema = ? ' +
        "AND type IN ('table','virtual') ORDER BY name",
    )
    .all(schema);
  const columns = database.prepare(
    'SELECT name, type, "notnull", pk, hidden FROM pragma_table_xinfo(?, ?) ' +
      'WHERE hidden IN (0,2,3) ORDER BY cid',
  );
  return tables.flatMap((table) => {
    const name = String(table.name);
    // Control state belongs to the destination. FTS shadow tables are exposed as virtual rows.
    if (
      excludedTables.includes(name) ||
      name === 'schema_migrations' ||
      name.startsWith('hh_storage_') ||
      (name.startsWith('sqlite_') && name !== 'sqlite_sequence')
    )
      return [];
    const fields = columns.all(name, schema) as unknown as Column[];
    if (!fields.length) throw new Error('storage_migration_invalid_table');
    const keys = new Set(fields.map((field) => field.name.toLowerCase()));
    const rowId = table.wr ? undefined : ['rowid', '_rowid_', 'oid'].find((key) => !keys.has(key));
    if ((!rowId && !table.wr) || keys.has(rowIdField))
      throw new Error('storage_migration_unsupported_table');
    return [
      {
        name,
        kind: table.kind === 'virtual' ? 'virtual' : 'table',
        rowId,
        strict: Number(table.strict),
        columns: fields,
      },
    ];
  });
}

function textEncoding(database: DatabaseSync, schema: Schema): string {
  const encoding = database.prepare('PRAGMA ' + schema + '.encoding').get()?.encoding;
  if (encoding !== 'UTF-8' && encoding !== 'UTF-16le' && encoding !== 'UTF-16be')
    throw new Error('storage_migration_invalid_text_encoding');
  return encoding;
}

function migrationDefinition(
  database: DatabaseSync,
  schema: Schema,
  tables: readonly Table[],
  excludedTables: readonly string[] = [],
) {
  const dataTables = new Set(tables.map(({ name }) => name));
  dataTables.add('schema_migrations');
  // These non-unique v28 indexes are deliberately deferred on nonempty upgrade databases.
  const optionalIndexes = new Set(
    database
      .prepare('SELECT name, "unique", origin, partial FROM pragma_index_list(?, ?)')
      .all('records', schema)
      .filter(
        ({ name, unique, origin, partial }) =>
          deferredDiagnosticIndexes.has(String(name)) &&
          unique === 0 &&
          origin === 'c' &&
          partial === 1,
      )
      .map(({ name }) => name),
  );
  const objects = database
    .prepare(
      'SELECT type, name, tbl_name, sql FROM ' +
        qualified(schema, 'sqlite_schema') +
        ' WHERE sql IS NOT NULL ORDER BY type,name',
    )
    .all()
    .filter(({ type, name, tbl_name }) => {
      if (
        excludedTables.includes(String(tbl_name)) ||
        String(name).startsWith('hh_storage_') ||
        String(tbl_name).startsWith('hh_storage_')
      )
        return false;
      if (type === 'table') return dataTables.has(String(name));
      return type !== 'index' || tbl_name !== 'records' || !optionalIndexes.has(name!);
    });
  return { encoding: textEncoding(database, schema), objects };
}

function rowFieldNames(table: Table): string[] {
  return [...(table.rowId ? [rowIdField] : []), ...table.columns.map(({ name }) => name)];
}

function writableColumns(table: Table): string[] {
  return [
    ...(table.rowId ? [table.rowId] : []),
    ...table.columns.filter(({ hidden }) => hidden === 0).map(({ name }) => name),
  ].map(identifier);
}

function rowKeys(table: Table): string[] {
  if (table.rowId) return [table.rowId];
  return table.columns
    .filter(({ pk }) => pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map(({ name }) => name);
}

function readCell(row: Record<string, SQLOutputValue>, index: number): Cell {
  const kind = row['kind_' + index];
  const value = row['value_' + index];
  if (kind === 'null' && value === null) return [kind, value];
  if (kind === 'integer' && typeof value === 'bigint') return [kind, value];
  if (kind === 'real' && typeof value === 'number') return [kind, value];
  if ((kind === 'text' || kind === 'blob') && value instanceof Uint8Array) return [kind, value];
  throw new Error('storage_migration_unsupported_value');
}

function cellProjection(fields: readonly string[]): string {
  return fields
    .map((name, index) => {
      const column = identifier(name);
      // Node's ordinary TEXT result stops at NUL. SQLite can return the full bytes as a BLOB.
      const kind = 'typeof(' + column + ')';
      return (
        kind +
        ' AS kind_' +
        index +
        ', CASE ' +
        kind +
        " WHEN 'text' THEN CAST(" +
        column +
        ' AS BLOB) ELSE ' +
        column +
        ' END AS value_' +
        index
      );
    })
    .join(',');
}

function* rows(database: DatabaseSync, schema: Schema, table: Table): Iterable<readonly Cell[]> {
  const fields = [...(table.rowId ? [table.rowId] : []), ...table.columns.map(({ name }) => name)];
  const statement = database.prepare(
    'SELECT ' +
      cellProjection(fields) +
      ' FROM ' +
      qualified(schema, table.name) +
      ' ORDER BY ' +
      rowKeys(table).map(identifier).join(','),
  );
  statement.setReadBigInts(true);
  for (const row of statement.iterate()) yield fields.map((_, index) => readCell(row, index));
}

function encodedCell(cell: Cell): readonly [string, string | null] {
  const [kind, value] = cell;
  if (kind === 'text' || kind === 'blob') return [kind, Buffer.from(value).toString('base64')];
  if (kind === 'real') return [kind, Object.is(value, -0) ? '-0' : String(value)];
  if (kind === 'integer') return [kind, value.toString()];
  return [kind, null];
}

function logicalValue(cell: Cell, decoder: TextDecoder): StorageMigrationRow[string] {
  if (cell[0] !== 'text') return cell[1];
  try {
    return decoder.decode(cell[1]);
  } catch (cause) {
    throw new Error('storage_migration_invalid_text_encoding', { cause });
  }
}

function* fingerprintBatches(
  database: DatabaseSync,
  schema: Schema,
  excludedTables: readonly string[] = [],
): Generator<undefined, StorageMigrationFingerprint> {
  const schemaVersion = Number(
    database.prepare('PRAGMA ' + schema + '.user_version').get()?.user_version,
  );
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1)
    throw new Error('storage_migration_invalid_schema_version');
  const tables = migrationTables(database, schema, excludedTables);
  const definition = migrationDefinition(database, schema, tables, excludedTables);
  const datasets = [];
  for (const table of tables) {
    const hash = createHash('sha256').update(JSON.stringify(table) + '\n');
    let rowCount = 0;
    for (const row of rows(database, schema, table)) {
      hash.update(JSON.stringify(row.map(encodedCell)) + '\n');
      rowCount += 1;
      if (rowCount % fingerprintBatchRows === 0) yield;
    }
    datasets.push({ id: table.name, rowCount, sha256: hash.digest('hex') });
  }
  const sha256 = createHash('sha256')
    .update(JSON.stringify({ schemaVersion, definition, datasets }))
    .digest('hex');
  return { schemaVersion, datasets, sha256 };
}

export function sqliteMigrationFingerprint(
  database: DatabaseSync,
  schema: Schema = 'main',
): StorageMigrationFingerprint {
  const batches = fingerprintBatches(database, schema);
  for (let result = batches.next(); ; result = batches.next()) {
    if (result.done) return result.value;
  }
}

/** Yield the event loop while the caller continues to own the database queue. */
export async function sqliteMigrationFingerprintInBatches(
  database: DatabaseSync,
  excludedTables: readonly string[] = [],
): Promise<StorageMigrationFingerprint> {
  const batches = fingerprintBatches(database, 'main', excludedTables);
  let scheduledYield = performance.now() + 8;
  for (let result = batches.next(); ; result = batches.next()) {
    if (result.done) return result.value;
    if (performance.now() >= scheduledYield) {
      await yieldToRuntime();
      scheduledYield = performance.now() + 8;
    }
  }
}

/** Yield logical rows separately from the opaque full-format snapshot. */
export async function* sqliteMigrationDataset(
  database: DatabaseSync,
  id: string,
): AsyncGenerator<readonly StorageMigrationRow[]> {
  const table = migrationTables(database, 'main').find(({ name }) => name === id);
  if (!table) throw new Error('storage_migration_unknown_dataset');
  const decoder = new TextDecoder(textEncoding(database, 'main'), { fatal: true, ignoreBOM: true });
  const fields = rowFieldNames(table);
  let batch: StorageMigrationRow[] = [];
  for (const row of rows(database, 'main', table)) {
    batch.push(
      Object.fromEntries(row.map((value, index) => [fields[index]!, logicalValue(value, decoder)])),
    );
    if (batch.length === 128) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

function restoreOrder(table: Table): number {
  if (table.name === 'sqlite_sequence') return 3;
  if (table.kind === 'virtual') return 2;
  // The records trigger derives this table. Restore its exact source contents after records.
  if (table.name === 'output_index') return 1;
  return 0;
}

async function clearRows(database: DatabaseSync, schema: Schema, table: Table): Promise<void> {
  const target = qualified(schema, table.name);
  const keys = rowKeys(table).map(identifier);
  if (!keys.length) {
    database.exec('DELETE FROM ' + target);
    return;
  }
  const columns = keys.join(',');
  const key = keys.length === 1 ? columns : `(${columns})`;
  const removeBatch = database.prepare(
    `DELETE FROM ${target} WHERE ${key} IN (SELECT ${columns} FROM ${target} ORDER BY ${columns} LIMIT ${restoreBatchRows})`,
  );
  while (Number(removeBatch.run().changes) === restoreBatchRows) await yieldToRuntime();
}

async function copyRows(
  database: DatabaseSync,
  from: Schema,
  to: Schema,
  table: Table,
  onRows: (rows: number) => void,
): Promise<void> {
  const columns = writableColumns(table).join(',');
  const source = qualified(from, table.name);
  const insert = `INSERT INTO ${qualified(to, table.name)}(${columns}) SELECT ${columns} FROM ${source}`;
  const fields = rowKeys(table);
  if (!fields.length) {
    onRows(Number(database.prepare(insert).run().changes));
    return;
  }
  // Keyset boundaries work for rowid and composite primary keys without scanning through OFFSETs.
  const order = fields.map(identifier).join(',');
  const asKey = (list: string) => (fields.length === 1 ? list : `(${list})`);
  const key = asKey(order);
  const parameters = (cells: Cell[]) =>
    asKey(cells.map(([kind]) => (kind === 'text' ? 'CAST(? AS TEXT)' : '?')).join(','));
  const values = (cells: Cell[]): SQLInputValue[] => cells.map(([, value]) => value);
  let previous: Cell[] | undefined;
  for (;;) {
    const after = previous ? ` WHERE ${key} > ${parameters(previous)}` : '';
    const bindings = previous ? values(previous) : [];
    const boundary = database.prepare(`SELECT ${cellProjection(fields)} FROM ${source}${after}
      ORDER BY ${order} LIMIT 1 OFFSET ${restoreBatchRows - 1}`);
    boundary.setReadBigInts(true);
    const row = boundary.get(...bindings);
    const next = row && fields.map((_, index) => readCell(row, index));
    const through = next ? `${after ? ' AND' : ' WHERE'} ${key} <= ${parameters(next)}` : '';
    const written = database
      .prepare(insert + after + through + ' ORDER BY ' + order)
      .run(...bindings, ...(next ? values(next) : []));
    onRows(Number(written.changes));
    if (next === undefined) return;
    previous = next;
    await yieldToRuntime();
  }
}

/** Copy SQLite rows inside the caller's migration transaction. */
export async function copySqliteMigrationData(
  database: DatabaseSync,
  from: Schema,
  to: Schema,
  onRows: (rows: number) => void = () => {},
  excludedTables: readonly string[] = [],
): Promise<void> {
  const source = migrationTables(database, from, excludedTables);
  const target = migrationTables(database, to, excludedTables);
  if (
    JSON.stringify(source) !== JSON.stringify(target) ||
    JSON.stringify(migrationDefinition(database, from, source, excludedTables)) !==
      JSON.stringify(migrationDefinition(database, to, target, excludedTables))
  )
    throw new Error('storage_migration_schema_mismatch');
  database.exec('PRAGMA defer_foreign_keys=ON');
  for (const table of target) await clearRows(database, to, table);
  for (const table of target.sort((a, b) => restoreOrder(a) - restoreOrder(b))) {
    // These tables are populated by triggers or AUTOINCREMENT during the base-table copy.
    if (table.name === 'output_index' || table.name === 'sqlite_sequence')
      await clearRows(database, to, table);
    await copyRows(database, from, to, table, onRows);
  }
  if (database.prepare(`PRAGMA ${to}.foreign_key_check`).get())
    throw new Error('storage_migration_foreign_key_mismatch');
}

export function countSqliteMigrationRows(
  database: DatabaseSync,
  excludedTables: readonly string[] = [],
): number {
  let rowCount = 0;
  for (const table of migrationTables(database, 'main', excludedTables)) {
    const count = database
      .prepare(`SELECT count(*) AS total FROM ${qualified('main', table.name)}`)
      .get()?.total;
    rowCount += Number(count);
    if (!Number.isSafeInteger(rowCount)) throw new Error('storage_check_invalid_row_count');
  }
  return rowCount;
}
