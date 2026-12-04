import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  PreparedStorageWrite,
  StorageSynchronousMutation,
  StorageSynchronousTopology,
} from '@hh/storage/backend';
import type {
  StorageReplicationActivation,
  StorageReplicationChange,
  StorageReplicationFrame,
  StorageReplicationPage,
  StorageReplicationPoint,
  StorageReplicationState,
  StorageReplicationValue,
} from '@hh/storage/replication';

import type { LegacyCollectionRouting } from '@hh/storage/migration';

import { changedFtsRowIds } from './replication-fts.js';
import { prepareSynchronousWrites, settleSynchronousWrites } from './synchronous-writes.js';
import { queuedTransaction, transaction } from './transaction.js';

const prefix = 'hh_storage_replication_';
const stateTable = prefix + 'state';
const frameTable = prefix + 'frame';
const receiptTable = prefix + 'receipt';
const commitGate = prefix + 'commit_gate';
const commitPermit = prefix + 'commit_permit';
const receiptLimit = 128;
const epochTable = prefix + 'epoch';
const scratch = prefix + 'scratch';
const encodeFn = prefix + 'encode';
const guardFn = prefix + 'writable';
const captureFn = prefix + 'capturing';
const logicalRowId = '__hh_storage_rowid__';
const maxPageBytes = 64 * 1024 * 1024;
// One update carries both images. Account for base64 expansion of existing large records.
const maxFrameBytes = 160 * 1024 * 1024;
const searchIndexes: Readonly<Record<string, string>> = {
  memory_chunks: 'memory_fts',
  memory_recent_messages: 'memory_recent_fts',
  memory_recent_jsonl_chunks: 'memory_recent_jsonl_fts',
};

type Cell = null | readonly ['integer' | 'real' | 'text' | 'blob', string];
type Image = readonly Cell[];
type Change = {
  readonly dataset: string;
  readonly before: Image | null;
  readonly after: Image | null;
};
type IndexChange = { readonly dataset: string; readonly rowid: Cell; readonly after: Image | null };
type Payload = {
  readonly schema: string;
  readonly rows: readonly Change[];
  readonly fts: readonly IndexChange[];
  readonly sequenceRows?: readonly Image[];
};
interface Table {
  readonly name: string;
  readonly rowid?: string;
  readonly fields: readonly string[];
  readonly keys: readonly number[];
  readonly primaryKey: readonly string[];
}
interface Inventory {
  readonly schema: string;
  readonly tables: ReadonlyMap<string, Table>;
  readonly fts: ReadonlyMap<string, Table>;
}

const id = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const tableName = (table: Table) => 'main.' + id(table.name);
const isBusiness = (name: string) =>
  !name.startsWith('hh_storage_') && !name.startsWith('sqlite_') && name !== 'schema_migrations';

function inventory(db: DatabaseSync): Inventory {
  const tableFields = db.prepare(
    'SELECT name,pk FROM pragma_table_xinfo(?,?) WHERE hidden=0 ORDER BY cid',
  );
  const tables = new Map<string, Table>();
  const fts = new Map<string, Table>();
  for (const row of db
    .prepare(
      "SELECT name,type,wr FROM pragma_table_list WHERE schema='main' AND type IN ('table','virtual') ORDER BY name",
    )
    .iterate()) {
    const name = String(row.name);
    if (!isBusiness(name)) continue;
    const columns = tableFields.all(name, 'main') as { name: string; pk: number }[];
    const names = new Set(columns.map((column) => column.name.toLowerCase()));
    const rowid = row.wr ? undefined : ['rowid', '_rowid_', 'oid'].find((key) => !names.has(key));
    const primaryKey = columns
      .filter(({ pk }) => pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map(({ name }) => name);
    const fields = [...(rowid ? [rowid] : []), ...columns.map((column) => column.name)];
    const keys = rowid ? [0] : primaryKey.map((name) => fields.indexOf(name));
    if (!keys.length || columns.length > 62 || names.has(logicalRowId))
      throw new Error('storage_replication_unsupported_table');
    const table: Table = Object.freeze({
      name,
      ...(rowid ? { rowid } : {}),
      keys: Object.freeze(keys),
      fields: Object.freeze(fields),
      primaryKey: Object.freeze(primaryKey),
    });
    if (row.type === 'virtual') {
      if (!Object.values(searchIndexes).includes(name) || !rowid)
        throw new Error('storage_replication_unsupported_index');
      fts.set(name, table);
    } else tables.set(name, table);
  }
  const definitions = db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE type IN ('table','trigger') AND sql IS NOT NULL ORDER BY type,name",
    )
    .all()
    .filter(
      (row) =>
        isBusiness(String(row.name)) &&
        (tables.has(String(row.tbl_name)) || fts.has(String(row.tbl_name))),
    );
  return {
    tables,
    fts,
    schema: createHash('sha256').update(JSON.stringify(definitions)).digest('hex'),
  };
}

function encodeValues(args: readonly SQLInputValue[]): string {
  const values: Cell[] = [];
  for (let index = 0; index < args.length; index += 2) {
    const type = args[index];
    const value = args[index + 1];
    if (type === 'null') values.push(null);
    else if ((type === 'blob' || type === 'text') && value instanceof Uint8Array)
      values.push([type, Buffer.from(value).toString('base64')]);
    else if (type === 'integer' && typeof value === 'bigint') values.push([type, value.toString()]);
    else if (type === 'real' && typeof value === 'number') values.push([type, String(value)]);
    else throw new Error('storage_replication_invalid_value');
  }
  return JSON.stringify(values);
}

function sqlImage(columns: readonly string[], qualifier = ''): string {
  const args = columns.flatMap((field) => {
    const column = qualifier + id(field);
    return [
      'typeof(' + column + ')',
      'CASE WHEN typeof(' +
        column +
        ")='text' THEN CAST(" +
        column +
        ' AS BLOB) ELSE ' +
        column +
        ' END',
    ];
  });
  return encodeFn + '(' + args.join(',') + ')';
}

const expression = (cell: Cell) => (cell?.[0] === 'text' ? 'CAST(? AS TEXT)' : '?');

function binding(cell: Cell): StorageReplicationValue {
  if (cell === null) return null;
  if (!Array.isArray(cell) || cell.length !== 2 || typeof cell[1] !== 'string')
    throw new Error('storage_replication_invalid_value');
  const [type, value] = cell;
  if (type === 'text' || type === 'blob') return Buffer.from(value, 'base64');
  if (type === 'integer') return BigInt(value);
  if (type === 'real' && !Number.isNaN(Number(value))) return Number(value);
  throw new Error('storage_replication_invalid_value');
}

function sqlGuardDefinitions(schema: Inventory): { name: string; sql: string }[] {
  let counter = 0;
  return [...schema.tables.values()].flatMap((table) =>
    ['INSERT', 'UPDATE', 'DELETE'].map((operation) => {
      const name = prefix + 'guard_' + counter++;
      return {
        name,
        sql:
          'CREATE TRIGGER ' +
          id(name) +
          ' BEFORE ' +
          operation +
          ' ON ' +
          tableName(table) +
          ' WHEN ' +
          guardFn +
          "() = 0 BEGIN SELECT RAISE(ABORT,'storage_replication_write_fenced'); END",
      };
    }),
  );
}

function verifyGuards(db: DatabaseSync, schema: Inventory): void {
  const definitions = sqlGuardDefinitions(schema);
  const byName = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?");
  for (const definition of definitions)
    if (byName.get(definition.name)?.sql !== definition.sql)
      throw new Error('storage_replication_guards_missing');
}

function installCapture(db: DatabaseSync, schema: Inventory): void {
  db.exec(
    'CREATE TEMP TABLE IF NOT EXISTS ' +
      scratch +
      ' (dataset TEXT,before_image TEXT,after_image TEXT)',
  );
  let counter = 0;
  for (const table of schema.tables.values()) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      const before = operation === 'INSERT' ? 'NULL' : sqlImage(table.fields, 'OLD.');
      const after = operation === 'DELETE' ? 'NULL' : sqlImage(table.fields, 'NEW.');
      db.exec(
        'CREATE TEMP TRIGGER IF NOT EXISTS ' +
          id(prefix + 'capture_' + counter++) +
          ' AFTER ' +
          operation +
          ' ON ' +
          tableName(table) +
          ' WHEN ' +
          captureFn +
          '() = 1' +
          ' BEGIN INSERT INTO ' +
          scratch +
          ' VALUES(' +
          literal(table.name) +
          ',' +
          before +
          ',' +
          after +
          '); END',
      );
    }
  }
}

function sequenceRows(db: DatabaseSync): Image[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get()) return [];
  return db
    .prepare('SELECT ' + sqlImage(['name', 'seq']) + ' AS image FROM sqlite_sequence ORDER BY name')
    .all()
    .map((row) => JSON.parse(String(row.image)) as Image);
}

function collect(
  db: DatabaseSync,
  schema: Inventory,
  previousSequences: readonly Image[],
  indexSessions: ReadonlyMap<string, ReturnType<DatabaseSync['createSession']>>,
  durableByteLimit?: number,
): Payload | null {
  const rows: Change[] = [];
  let rowBytes = 0;
  for (const row of db.prepare('SELECT * FROM temp.' + scratch + ' ORDER BY rowid').iterate()) {
    const dataset = String(row.dataset);
    const beforeImage = row.before_image === null ? null : String(row.before_image);
    const afterImage = row.after_image === null ? null : String(row.after_image);
    if (durableByteLimit !== undefined) {
      rowBytes +=
        (beforeImage === null ? 0 : Buffer.byteLength(beforeImage)) +
        (afterImage === null ? 0 : Buffer.byteLength(afterImage));
      if (rowBytes > durableByteLimit) throw new Error('storage_replication_frame_too_large');
    }
    const before = beforeImage === null ? null : (JSON.parse(beforeImage) as Image);
    const after = afterImage === null ? null : (JSON.parse(afterImage) as Image);
    rows.push({ dataset, before, after });
  }
  const fts: IndexChange[] = [];
  for (const [dataset, session] of indexSessions) {
    const changes = session.changeset();
    if (durableByteLimit !== undefined && changes.byteLength > durableByteLimit)
      throw new Error('storage_replication_frame_too_large');
    const rowids = changedFtsRowIds(changes, dataset + '_content');
    const table = schema.fts.get(dataset)!;
    const lookup = db.prepare(
      'SELECT ' +
        sqlImage(table.fields) +
        ' AS image FROM ' +
        tableName(table) +
        ' WHERE ' +
        id(table.rowid!) +
        '=?',
    );
    for (const key of rowids) {
      const rowid = ['integer', key.toString()] as const;
      const row = lookup.get(key);
      if (durableByteLimit !== undefined) {
        if (row) rowBytes += Buffer.byteLength(String(row.image));
        if (rowBytes > durableByteLimit) throw new Error('storage_replication_frame_too_large');
      }
      fts.push({ dataset, rowid, after: row ? (JSON.parse(String(row.image)) as Image) : null });
    }
  }
  const sequences = sequenceRows(db);
  const changed = JSON.stringify(sequences) !== JSON.stringify(previousSequences);
  return rows.length || fts.length || changed
    ? { schema: schema.schema, rows, fts, ...(changed ? { sequenceRows: sequences } : {}) }
    : null;
}

function freezePayload(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value)) freezePayload(child);
  Object.freeze(value);
}

function assertImage(table: Table, image: Image): void {
  if (!Array.isArray(image) || image.length !== table.fields.length)
    throw new Error('storage_replication_invalid_row');
}

function insertImage(db: DatabaseSync, table: Table, image: Image): void {
  assertImage(table, image);
  db.prepare(
    'INSERT INTO ' +
      tableName(table) +
      '(' +
      table.fields.map(id).join(',') +
      ') VALUES (' +
      image.map(expression).join(',') +
      ')',
  ).run(...image.map(binding));
}

function applyChange(
  db: DatabaseSync,
  table: Table,
  change: Change,
  allowIdenticalInsert = false,
): void {
  const { before, after } = change;
  if (!before) {
    if (!after) throw new Error('storage_replication_invalid_row');
    try {
      insertImage(db, table, after);
    } catch (error) {
      if (
        !allowIdenticalInsert ||
        !(error instanceof Error) ||
        !('errcode' in error && (error.errcode === 1555 || error.errcode === 2067))
      )
        throw error;
      // A retained split peer may already have a row that the new primary lazily creates.
      const existing = findImage(
        db,
        table,
        table.keys.map((index) => table.fields[index]!),
        table.keys.map((index) => after[index]!),
      );
      if (JSON.stringify(existing) !== JSON.stringify(after)) throw error;
    }
    return;
  }
  assertImage(table, before);
  const keys = table.keys.map((index) => before[index]!);
  const where = table.keys
    .map((index) => id(table.fields[index]!) + ' IS ' + expression(before[index]!))
    .join(' AND ');
  const params = keys.map(binding);
  if (
    db
      .prepare(
        'SELECT ' +
          sqlImage(table.fields) +
          ' AS image FROM ' +
          tableName(table) +
          ' WHERE ' +
          where,
      )
      .get(...params)?.image !== JSON.stringify(before)
  )
    throw new Error('storage_replication_row_diverged');
  if (after) {
    assertImage(table, after);
    db.prepare(
      'UPDATE ' +
        tableName(table) +
        ' SET ' +
        table.fields.map((name, index) => id(name) + '=' + expression(after[index]!)).join(',') +
        ' WHERE ' +
        where,
    ).run(...after.map(binding), ...params);
  } else db.prepare('DELETE FROM ' + tableName(table) + ' WHERE ' + where).run(...params);
}

function withoutBusinessTriggers(db: DatabaseSync, operation: () => void): void {
  // Trigger-produced source rows are already present in the frame.
  const triggers = db
    .prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY rowid")
    .all()
    .filter((row) => !String(row.name).startsWith(prefix));
  for (const trigger of triggers) db.exec('DROP TRIGGER main.' + id(String(trigger.name)));
  operation();
  for (const trigger of triggers) db.exec(String(trigger.sql));
}

function applyIndex(db: DatabaseSync, table: Table, rowid: Cell, after: Image | null): void {
  db.prepare('DELETE FROM ' + tableName(table) + ' WHERE ' + id(table.rowid!) + '=?').run(
    binding(rowid),
  );
  if (after) {
    if (JSON.stringify(rowid) !== JSON.stringify(after[0]))
      throw new Error('storage_replication_invalid_index');
    insertImage(db, table, after);
  }
}

function applyPayload(
  db: DatabaseSync,
  schema: Inventory,
  payload: Payload,
  allowIdenticalInsert = false,
): void {
  if (schema.schema !== payload.schema) throw new Error('storage_replication_schema_mismatch');
  withoutBusinessTriggers(db, () => {
    for (const row of payload.rows) {
      const table = schema.tables.get(row.dataset);
      if (!table) throw new Error('storage_replication_invalid_dataset');
      applyChange(db, table, row, allowIdenticalInsert);
    }
    for (const index of payload.fts) {
      const table = schema.fts.get(index.dataset);
      if (!table) throw new Error('storage_replication_invalid_index');
      applyIndex(db, table, index.rowid, index.after);
    }
    if (payload.sequenceRows) {
      db.exec('DELETE FROM sqlite_sequence');
      const insert = db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES(CAST(? AS TEXT),?)');
      for (const row of payload.sequenceRows) {
        if (row.length !== 2 || row[0]?.[0] !== 'text' || row[1]?.[0] !== 'integer')
          throw new Error('storage_replication_invalid_sequence');
        insert.run(binding(row[0]), binding(row[1]));
      }
    }
  });
}

// A split file owns local row numbers. Map by the v1 business key and let v1 allocate
// its own row numbers, including those referenced by SQLite's full-text indexes.
const generatedRowIds = new Map([
  ['progress', { column: 'seq', key: ['progress_id'] }],
  [
    'memory_chunks',
    { column: 'rowid', key: ['tenant', 'account', 'agent', 'memory_id', 'chunk_id'] },
  ],
  [
    'memory_recent_messages',
    {
      column: 'id',
      key: [
        'tenant',
        'account',
        'agent',
        'source_kind',
        'connection_id',
        'conversation_id',
        'source_message_id',
      ],
    },
  ],
  ['memory_recent_jsonl_chunks', { column: 'row_id', key: ['import_id', 'line', 'part'] }],
]);

export const sqliteLegacyWritesProtocol = 'hh.sqlite.legacy/1';
export const sqliteSplitWritesProtocol = 'hh.sqlite.split/1';

export type SqliteCaptureSource =
  | { readonly kind: 'legacy'; readonly routing?: LegacyCollectionRouting }
  | { readonly kind: 'split'; readonly recordTable: string };

type SqliteMutationSource = SqliteCaptureSource & {
  readonly schema: string;
  readonly recordTable: string;
  table(dataset: string): Table | undefined;
  findRow(dataset: string, field: string, value: Cell): Image | undefined;
};

type SqliteSynchronousMutation = StorageSynchronousMutation & {
  readonly sqliteSource?: SqliteMutationSource;
};

function legacySqliteSource(mutation: StorageSynchronousMutation) {
  const source = (mutation as SqliteSynchronousMutation).sqliteSource;
  return source?.kind === 'legacy' ? source : undefined;
}

export function isLegacySqliteMutation(mutation: StorageSynchronousMutation): boolean {
  return legacySqliteSource(mutation) !== undefined;
}

function imageField(table: Table, image: Image, column: string): Cell {
  const index = table.fields.indexOf(column, table.rowid ? 1 : 0);
  if (index < 0) throw new Error('storage_synchronous_legacy_schema_mismatch: ' + table.name);
  return image[index]!;
}

function findImage(
  db: DatabaseSync,
  table: Table,
  fields: readonly string[],
  cells: readonly Cell[],
): Image | undefined {
  const where = fields.map((field, index) => id(field) + ' IS ' + expression(cells[index]!));
  const row = db
    .prepare(
      'SELECT ' +
        sqlImage(table.fields) +
        ' AS image FROM ' +
        tableName(table) +
        ' WHERE ' +
        where.join(' AND '),
    )
    .get(...cells.map(binding));
  return row && (JSON.parse(String(row.image)) as Image);
}

/** Partition a v1 write without discarding the source identity of its rows or FTS entries. */
export function partitionLegacySqliteMutation(
  mutation: StorageSynchronousMutation,
  route: (
    dataset: string,
    text: (field: string) => string,
    legacyRouting: LegacyCollectionRouting | undefined,
  ) => string,
): ReadonlyMap<string, StorageSynchronousMutation> {
  const source = legacySqliteSource(mutation);
  if (!source) throw new Error('storage_synchronous_missing_legacy_source');
  const payload = validatePayload(mutation.payload);
  if (source.schema !== payload.schema) throw new Error('storage_replication_schema_mismatch');
  const partitions = new Map<string, { rows: Change[]; fts: IndexChange[] }>();
  const table = (dataset: string) => {
    const found = source.table(dataset);
    if (!found) throw new Error('storage_replication_invalid_dataset: ' + dataset);
    return found;
  };
  function relatedRow(table: Table, field: string, value: Cell) {
    const index = table.fields.indexOf(field);
    if (index < 0) throw new Error('storage_synchronous_legacy_schema_mismatch: ' + table.name);
    const current = source!.findRow(table.name, field, value);
    if (current) return current;
    return payload.rows.find(
      ({ dataset, before }) =>
        dataset === table.name && before && JSON.stringify(before[index]) === JSON.stringify(value),
    )?.before;
  }
  function key(from: Table, row: Image) {
    let owner = from;
    let image = row;
    if (from.name === 'goal_sessions') {
      owner = table('goals');
      const goal = relatedRow(owner, 'goal_id', imageField(from, row, 'goal_id'));
      if (!goal) throw new Error('storage_synchronous_missing_goal');
      image = goal;
    }
    return route(
      from.name,
      (field) => {
        const value = imageField(owner, image, field);
        if (value?.[0] !== 'text') throw new Error('storage_synchronous_invalid_scope');
        return Buffer.from(value[1], 'base64').toString('utf8');
      },
      source!.routing,
    );
  }
  function partition(key: string) {
    let part = partitions.get(key);
    if (!part) partitions.set(key, (part = { rows: [], fts: [] }));
    return part;
  }
  for (const row of payload.rows) {
    const from = table(row.dataset);
    const image = row.before ?? row.after;
    if (!image) throw new Error('storage_replication_invalid_row');
    const location = key(from, image);
    if (row.before && row.after && key(from, row.after) !== location)
      throw new Error('storage_synchronous_scope_changed');
    partition(location).rows.push(row);
  }
  for (const index of payload.fts) {
    const dataset = Object.keys(searchIndexes).find(
      (name) => searchIndexes[name] === index.dataset,
    );
    if (!dataset) throw new Error('storage_replication_invalid_index');
    const owner = table(dataset);
    const image = owner.rowid && relatedRow(owner, owner.rowid, index.rowid);
    if (!image) throw new Error('storage_replication_invalid_index');
    partition(key(owner, image)).fts.push(index);
  }
  return new Map(
    [...partitions].map(([key, part]) => {
      const payloadPart = { schema: payload.schema, ...part };
      freezePayload(payloadPart);
      const projected: SqliteSynchronousMutation = Object.freeze({
        operationId: mutation.operationId,
        payload: payloadPart,
        sqliteSource: source,
      });
      return [key, projected];
    }),
  );
}

function mirrorMappedRows(
  db: DatabaseSync,
  target: Inventory,
  source: SqliteMutationSource,
  payload: Payload,
  targetRecordTable: string,
): void {
  if (source.schema !== payload.schema) throw new Error('storage_replication_schema_mismatch');
  const mappedIndexRows = new Map<string, Map<string, Cell>>();
  const deletedIndexRows = new Map<string, Map<string, Cell[]>>();

  function findMappedRow(from: Table, to: Table, image: Image) {
    const key = generatedRowIds.get(to.name)?.key ?? to.primaryKey;
    if (!key.length) throw new Error('storage_synchronous_legacy_schema_mismatch: ' + to.name);
    return findImage(
      db,
      to,
      key,
      key.map((field) => imageField(from, image, field)),
    );
  }

  function applyRow(row: Change) {
    if (row.dataset === 'storage_metadata') return;
    const from = source.table(row.dataset);
    const to = target.tables.get(
      row.dataset === source.recordTable ? targetRecordTable : row.dataset,
    );
    if (!from || !to) throw new Error('storage_replication_invalid_dataset: ' + row.dataset);
    const image = row.before ?? row.after;
    if (!image) throw new Error('storage_replication_invalid_row');
    const current = findMappedRow(from, to, image);
    const generated = generatedRowIds.get(to.name)?.column;
    const mapped = (sourceImage: Image, existing?: Image) =>
      to.fields.map((field, index) =>
        (to.rowid && index === 0) || field === generated
          ? (existing?.[index] ?? null)
          : imageField(from, sourceImage, field),
      );
    const index = searchIndexes[to.name];
    const mayBeArchived =
      row.dataset === source.recordTable &&
      ['event_batches', 'event_requests'].some(
        (collection) =>
          JSON.stringify(imageField(from, image, 'collection')) ===
          JSON.stringify(['text', Buffer.from(collection).toString('base64')]),
      );
    if (!current) {
      if (row.before && source.kind === 'legacy' && mayBeArchived) {
        // The v2 migration can omit completed events retained in the v1 source.
        if (row.after) insertImage(db, to, mapped(row.after));
        return;
      }
      if (row.before || !row.after)
        throw new Error('storage_replication_row_diverged: ' + row.dataset);
      insertImage(db, to, mapped(row.after));
    } else if (row.before) {
      if (JSON.stringify(current) !== JSON.stringify(mapped(row.before, current)))
        throw new Error('storage_replication_row_diverged: ' + row.dataset);
      applyChange(db, to, {
        ...row,
        before: current,
        after: row.after && mapped(row.after, current),
      });
    } else if (row.after && to.name === 'records' && mayBeArchived) {
      // The startup copy may omit archived records that can be created again during the window.
      applyChange(db, to, { ...row, before: current, after: mapped(row.after, current) });
    } else if (to.name !== 'output_index_scopes') {
      throw new Error('storage_replication_row_diverged: ' + row.dataset);
    }
    if (!index) return;
    if (row.before && !row.after && current) {
      let deleted = deletedIndexRows.get(index);
      if (!deleted) deletedIndexRows.set(index, (deleted = new Map()));
      const key = JSON.stringify(row.before[0]);
      const keys = deleted.get(key) ?? [];
      keys.push(current[0]!);
      deleted.set(key, keys);
      mappedIndexRows.get(index)?.delete(key);
    }
    if (row.after) {
      let changed = mappedIndexRows.get(index);
      if (!changed) mappedIndexRows.set(index, (changed = new Map()));
      const rowid = (current ?? findMappedRow(from, to, row.after))?.[0];
      if (!rowid) throw new Error('storage_replication_invalid_index');
      changed.set(JSON.stringify(row.after[0]), rowid);
    }
  }

  withoutBusinessTriggers(db, () => {
    for (const row of payload.rows) applyRow(row);
    for (const [dataset, deleted] of deletedIndexRows) {
      const table = target.fts.get(dataset)!;
      for (const ids of deleted.values())
        for (const rowid of ids) applyIndex(db, table, rowid, null);
    }
    for (const index of payload.fts) {
      const table = target.fts.get(index.dataset);
      const dataset = Object.keys(searchIndexes).find(
        (name) => searchIndexes[name] === index.dataset,
      );
      const from = dataset ? source.table(dataset) : undefined;
      const to = dataset ? target.tables.get(dataset) : undefined;
      if (!table || !from?.rowid || !to) throw new Error('storage_replication_invalid_index');
      const key = JSON.stringify(index.rowid);
      let rowid = mappedIndexRows.get(index.dataset)?.get(key);
      if (!rowid) {
        const owner = source.findRow(from.name, from.rowid, index.rowid);
        if (owner) rowid = findMappedRow(from, to, owner)?.[0];
      }
      if (rowid) applyIndex(db, table, rowid, index.after && [rowid, ...index.after.slice(1)]);
      else if (index.after || !deletedIndexRows.get(index.dataset)?.has(key))
        throw new Error('storage_replication_invalid_index');
    }
    // The only autoincrement table uses v1's own allocator and updates sqlite_sequence itself.
  });
}

function requirePoint(point: StorageReplicationPoint): void {
  if (
    !point ||
    typeof point.epoch !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(point.epoch) ||
    !Number.isSafeInteger(point.sequence) ||
    point.sequence < 0
  )
    throw new Error('storage_replication_invalid_point');
}

function samePoint(first?: StorageReplicationPoint, second?: StorageReplicationPoint): boolean {
  return first?.epoch === second?.epoch && first?.sequence === second?.sequence;
}

function checksum(point: StorageReplicationPoint, bytes: Uint8Array): string {
  return createHash('sha256')
    .update(JSON.stringify([point.epoch, point.sequence]))
    .update(bytes)
    .digest('hex');
}

function decodeFrame(frame: StorageReplicationFrame): Payload {
  requirePoint(frame.point);
  if (
    !(frame.data instanceof Uint8Array) ||
    !frame.data.length ||
    frame.data.length > maxFrameBytes ||
    checksum(frame.point, frame.data) !== frame.sha256
  )
    throw new Error('storage_replication_invalid_frame');
  return validatePayload(JSON.parse(Buffer.from(frame.data).toString('utf8')));
}

function validatePayload(value: unknown): Payload {
  const payload = value as Payload;
  if (
    !payload ||
    typeof payload !== 'object' ||
    typeof payload.schema !== 'string' ||
    !Array.isArray(payload.rows) ||
    !Array.isArray(payload.fts) ||
    (payload.sequenceRows !== undefined && !Array.isArray(payload.sequenceRows))
  )
    throw new Error('storage_replication_invalid_frame');
  return payload;
}

export function readSqliteReplicationState(
  db: DatabaseSync,
  schema: 'main' | 'migration_snapshot' = 'main',
): StorageReplicationState | null {
  if (
    !db
      .prepare('SELECT 1 FROM ' + schema + ".sqlite_schema WHERE type='table' AND name=?")
      .get(stateTable)
  )
    return null;
  const row = db
    .prepare(
      'SELECT role,epoch,position,retained_after FROM ' +
        schema +
        '.' +
        stateTable +
        ' WHERE singleton=1',
    )
    .get();
  if (!row) throw new Error('storage_replication_state_invalid');
  const point = { epoch: String(row.epoch), sequence: Number(row.position) };
  requirePoint(point);
  const retainedAfter = Number(row.retained_after);
  if (
    (row.role !== 'primary' && row.role !== 'follower') ||
    !Number.isSafeInteger(retainedAfter) ||
    retainedAfter < 0 ||
    retainedAfter > point.sequence
  )
    throw new Error('storage_replication_state_invalid');
  return { role: row.role, point, retainedAfter };
}

/** A physical copy is a new instance, with no inherited replication ownership or journal. */
export function clearCopiedSqliteReplication(db: DatabaseSync): void {
  const guards = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB ?")
    .all(prefix + 'guard_[0-9]*');
  clearSqliteReplication(
    db,
    guards.map(({ name }) => String(name)),
  );
}

function clearSqliteReplication(db: DatabaseSync, guards: readonly string[]): void {
  transaction(db, () => {
    for (const name of guards) db.exec('DROP TRIGGER main.' + id(name));
    for (const table of [stateTable, frameTable, receiptTable, epochTable])
      db.exec('DROP TABLE IF EXISTS main.' + id(table));
  });
}

export class SqliteReplication {
  #writable = false;
  #capturing = false;
  #schema: Inventory | undefined;

  constructor(
    private readonly db: DatabaseSync,
    private readonly exclusive: boolean,
    private readonly durableByteLimit = maxFrameBytes,
  ) {
    db.function(guardFn, () => Number(this.#writable && db.isTransaction));
    db.function(captureFn, () => Number(this.#capturing));
    db.function(encodeFn, { varargs: true, useBigIntArguments: true }, (...args) =>
      encodeValues(args),
    );
  }

  assertOpen(): void {
    if (!this.state()) return;
    this.#requireExclusive();
    verifyGuards(this.db, inventory(this.db));
  }

  state(): StorageReplicationState | null {
    return readSqliteReplicationState(this.db);
  }

  deactivate(expected: Pick<StorageReplicationState, 'role' | 'point'>): void {
    this.#requireExclusive();
    const state = this.state();
    if (!state) return;
    if (state.role !== expected.role || !samePoint(state.point, expected.point))
      throw new Error('storage_replication_checkpoint_conflict');
    const schema = inventory(this.db);
    verifyGuards(this.db, schema);
    clearSqliteReplication(
      this.db,
      sqlGuardDefinitions(schema).map(({ name }) => name),
    );
    this.#schema = undefined;
  }

  activate(input: StorageReplicationActivation): StorageReplicationState {
    this.#requireExclusive();
    requirePoint(input.start);
    if (
      (input.role !== 'primary' && input.role !== 'follower') ||
      (input.role === 'primary' && input.start.sequence !== 0)
    )
      throw new Error('storage_replication_invalid_activation');
    return this.#transaction(() => {
      const before = this.state();
      const schema = inventory(this.db);
      if (before?.point.epoch === input.start.epoch) {
        if (input.role !== before.role || input.start.sequence > before.point.sequence)
          throw new Error('storage_replication_epoch_conflict');
        verifyGuards(this.db, schema);
        return before;
      }
      if (!samePoint(input.expected, before?.point))
        throw new Error('storage_replication_checkpoint_conflict');
      if (!before) {
        this.db.exec(
          'CREATE TABLE ' +
            stateTable +
            ' (singleton INTEGER PRIMARY KEY CHECK(singleton=1),' +
            'role TEXT NOT NULL,epoch TEXT NOT NULL,position INTEGER NOT NULL,retained_after INTEGER NOT NULL);' +
            'CREATE TABLE ' +
            frameTable +
            ' (epoch TEXT NOT NULL,seq INTEGER NOT NULL,sha256 TEXT NOT NULL,' +
            'data BLOB NOT NULL,PRIMARY KEY(epoch,seq));' +
            'CREATE TABLE ' +
            receiptTable +
            ' (epoch TEXT NOT NULL,seq INTEGER NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(epoch,seq));' +
            'CREATE TABLE ' +
            epochTable +
            ' (epoch TEXT NOT NULL PRIMARY KEY);',
        );
        for (const definition of sqlGuardDefinitions(schema)) this.db.exec(definition.sql);
      }
      verifyGuards(this.db, schema);
      return this.#enterEpoch(input.role, input.start);
    });
  }

  replaceFollower<T>(
    previous: StorageReplicationPoint,
    start: StorageReplicationPoint,
    restore: () => Promise<T>,
  ): Promise<T> {
    this.#requireExclusive();
    requirePoint(previous);
    requirePoint(start);
    return queuedTransaction(this.db, async () => {
      if (!samePoint(this.#state('follower', previous).point, previous))
        throw new Error('storage_replication_checkpoint_conflict');
      verifyGuards(this.db, inventory(this.db));
      this.#enterEpoch('follower', start);
      this.#writable = true;
      try {
        return await restore();
      } finally {
        this.#writable = false;
      }
    });
  }

  #enterEpoch(
    role: StorageReplicationState['role'],
    point: StorageReplicationPoint,
  ): StorageReplicationState {
    if (this.db.prepare('SELECT 1 FROM ' + epochTable + ' WHERE epoch=?').get(point.epoch))
      throw new Error('storage_replication_epoch_conflict');
    this.db.prepare('INSERT INTO ' + epochTable + ' VALUES(?)').run(point.epoch);
    this.db.exec('DELETE FROM ' + frameTable + '; DELETE FROM ' + receiptTable);
    this.db
      .prepare(
        'INSERT INTO ' +
          stateTable +
          ' VALUES(1,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET role=excluded.role,' +
          'epoch=excluded.epoch,position=excluded.position,retained_after=excluded.retained_after',
      )
      .run(role, point.epoch, point.sequence, point.sequence);
    return { role, point, retainedAfter: point.sequence };
  }

  /** The caller serializes this method and all control operations on the same connection. */
  async capture<T>(
    operation: () => T | Promise<T>,
    topology: StorageSynchronousTopology | null = null,
    captureSource?: SqliteCaptureSource,
  ): Promise<T> {
    const targets = topology?.role === 'primary' ? topology.targets : [];
    const state = this.state();
    if (!state && !topology) return operation();
    this.#requireExclusive();
    if (topology?.role === 'primary' && state?.role === 'follower')
      throw new Error('storage_synchronous_durable_replication_conflict');
    if (topology?.role === 'peer' || state?.role === 'follower') return this.#readOnly(operation);
    if (!state && !targets.length) return operation();
    if (!this.#schema) {
      const schema = inventory(this.db);
      if (state) verifyGuards(this.db, schema);
      installCapture(this.db, schema);
      this.#schema = schema;
    }
    const schema = this.#schema;
    this.db.exec('BEGIN IMMEDIATE');
    this.#writable = true;
    this.#capturing = true;
    const indexSessions = new Map<string, ReturnType<DatabaseSync['createSession']>>();
    let prepared: PreparedStorageWrite[] = [];
    let committed = false;
    try {
      if (state && !samePoint(state.point, this.state()?.point))
        throw new Error('storage_replication_checkpoint_conflict');
      this.#armCommitGate();
      const schemaVersion = this.db.prepare('PRAGMA schema_version').get()?.schema_version;
      const sequences = sequenceRows(this.db);
      this.db.exec('DELETE FROM temp.' + scratch);
      for (const index of schema.fts.keys())
        indexSessions.set(index, this.db.createSession({ table: index + '_content' }));
      const result = await operation();
      if (!this.db.isTransaction) throw new Error('storage_replication_transaction_escaped');
      if (this.db.prepare('PRAGMA schema_version').get()?.schema_version !== schemaVersion)
        throw new Error('storage_replication_schema_changed');
      const payload = collect(
        this.db,
        schema,
        sequences,
        indexSessions,
        state ? this.durableByteLimit : undefined,
      );
      if (payload) {
        if (state) {
          const point = { epoch: state.point.epoch, sequence: state.point.sequence + 1 };
          const data = Buffer.from(JSON.stringify(payload));
          if (data.byteLength > this.durableByteLimit)
            throw new Error('storage_replication_frame_too_large');
          requirePoint(point);
          this.db
            .prepare('INSERT INTO ' + frameTable + ' VALUES(?,?,?,?)')
            .run(point.epoch, point.sequence, checksum(point, data), data);
          this.db
            .prepare('UPDATE ' + stateTable + ' SET position=? WHERE singleton=1')
            .run(point.sequence);
        }
        if (targets.length) {
          freezePayload(payload);
          const route =
            captureSource ??
            (schema.tables.has('records') ? ({ kind: 'legacy' } as const) : undefined);
          let sourceReadable = true;
          const sqliteSource: SqliteMutationSource | undefined =
            route &&
            Object.freeze({
              ...route,
              schema: schema.schema,
              recordTable: route.kind === 'split' ? route.recordTable : 'records',
              table: (dataset: string) => schema.tables.get(dataset),
              findRow: (dataset: string, field: string, value: Cell) => {
                if (!sourceReadable || !this.db.isTransaction)
                  throw new Error('storage_synchronous_source_closed');
                const table = schema.tables.get(dataset);
                if (!table || !table.fields.includes(field))
                  throw new Error('storage_synchronous_invalid_source_field');
                return findImage(this.db, table, [field], [value]);
              },
            });
          const mutation: SqliteSynchronousMutation = Object.freeze({
            operationId: randomUUID(),
            payload,
            ...(sqliteSource && { sqliteSource }),
          });
          try {
            prepared = await prepareSynchronousWrites(targets, mutation);
          } finally {
            sourceReadable = false;
          }
        }
      }
      this.db.exec('DELETE FROM temp.' + scratch);
      this.db.exec('DELETE FROM temp.' + commitGate + ' WHERE id=1');
      this.db.exec('COMMIT');
      committed = true;
      if (prepared.length) await settleSynchronousWrites(prepared, 'commit');
      return result;
    } catch (error) {
      if (committed) throw error;
      const errors = [error];
      try {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
      } catch (failure) {
        errors.push(failure);
      }
      try {
        await settleSynchronousWrites(prepared, 'rollback');
      } catch (failure) {
        errors.push(failure);
      }
      if (errors.length > 1) throw new AggregateError(errors, 'storage_synchronous_write_failed');
      throw error;
    } finally {
      this.#capturing = false;
      this.#writable = false;
      for (const session of indexSessions.values()) session.close();
    }
  }

  validateSynchronousTopology(topology: StorageSynchronousTopology | null): void {
    if (!topology) return;
    this.#requireExclusive();
    const state = this.state();
    if (state && (topology.role === 'peer' || state.role === 'follower'))
      throw new Error('storage_synchronous_durable_replication_conflict');
  }

  prepareSynchronousWrite(
    mutation: StorageSynchronousMutation,
    mapped?: { readonly targetRecordTable: string; readonly from: 'legacy' | 'split' },
  ) {
    this.#requireExclusive();
    if (this.state()) throw new Error('storage_synchronous_durable_replication_conflict');
    if (
      typeof mutation?.operationId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        mutation.operationId,
      )
    )
      throw new Error('storage_synchronous_invalid_operation');
    const payload = validatePayload(mutation.payload);
    const schema = inventory(this.db);
    if (this.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1)
      throw new Error('storage_replication_foreign_keys_disabled');
    this.db.exec('BEGIN IMMEDIATE');
    const rollback = () => {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    };
    try {
      this.db.exec('PRAGMA defer_foreign_keys=ON');
      const source = (mutation as SqliteSynchronousMutation).sqliteSource;
      if (mapped && source?.kind === mapped.from)
        mirrorMappedRows(this.db, schema, source, payload, mapped.targetRecordTable);
      else applyPayload(this.db, schema, payload, source?.kind === 'split');
      return {
        rollback,
        commit: () => {
          try {
            this.db.exec('COMMIT');
          } catch (error) {
            rollback();
            throw error;
          }
        },
      };
    } catch (error) {
      rollback();
      throw error;
    }
  }

  read(
    after: StorageReplicationPoint,
    options: { maxFrames?: number; maxBytes?: number } = {},
  ): StorageReplicationPage {
    this.#requireExclusive();
    requirePoint(after);
    const state = this.#state('primary', after);
    if (after.sequence < state.retainedAfter || after.sequence > state.point.sequence)
      throw new Error('storage_replication_gap');
    const maxFrames = options.maxFrames ?? 32;
    const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
    if (
      !Number.isSafeInteger(maxFrames) ||
      maxFrames < 1 ||
      maxFrames > 128 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      maxBytes > maxPageBytes
    )
      throw new Error('storage_replication_invalid_page');
    const frames: StorageReplicationFrame[] = [];
    let bytes = 0;
    let sequence = after.sequence + 1;
    for (const row of this.db
      .prepare(
        'SELECT seq,sha256,data FROM ' +
          frameTable +
          ' WHERE epoch=? AND seq>? ORDER BY seq LIMIT ?',
      )
      .iterate(after.epoch, after.sequence, maxFrames)) {
      if (
        row.seq !== sequence ||
        !(row.data instanceof Uint8Array) ||
        typeof row.sha256 !== 'string'
      )
        throw new Error('storage_replication_gap');
      // Never split an individual committed frame between pages.
      if (frames.length && bytes + row.data.byteLength > maxBytes) break;
      frames.push({ point: { epoch: after.epoch, sequence }, sha256: row.sha256, data: row.data });
      bytes += row.data.byteLength;
      sequence += 1;
    }
    if (after.sequence < state.point.sequence && !frames.length)
      throw new Error('storage_replication_gap');
    return { head: state.point, frames };
  }

  projectableDatasets(): readonly string[] {
    return [...(this.#schema ?? inventory(this.db)).tables.keys()];
  }

  project(
    frame: StorageReplicationFrame,
    datasets: readonly string[],
  ): readonly StorageReplicationChange[] {
    const payload = decodeFrame(frame);
    const schema = this.#schema ?? inventory(this.db);
    if (payload.schema !== schema.schema) throw new Error('storage_replication_schema_mismatch');
    const selected = new Set(datasets);
    for (const dataset of selected)
      if (!schema.tables.has(dataset)) throw new Error('storage_replication_invalid_dataset');
    return payload.rows.flatMap((change) => {
      if (!selected.has(change.dataset)) return [];
      const table = schema.tables.get(change.dataset);
      if (!table) throw new Error('storage_replication_invalid_dataset');
      const nameAt = (index: number) =>
        table.rowid && index === 0 ? logicalRowId : table.fields[index]!;
      const project = (image: Image | null) => {
        if (!image) return null;
        assertImage(table, image);
        return Object.fromEntries(
          image.map((cell, index) => {
            const value: StorageReplicationValue =
              cell?.[0] === 'text'
                ? new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(cell[1], 'base64'))
                : binding(cell);
            return [nameAt(index), value];
          }),
        );
      };
      return [
        {
          dataset: change.dataset,
          keyFields: table.keys.map(nameAt),
          before: project(change.before),
          after: project(change.after),
        },
      ];
    });
  }

  apply(frame: StorageReplicationFrame): StorageReplicationPoint {
    this.#requireExclusive();
    const payload = decodeFrame(frame);
    return this.#transaction(() => {
      const state = this.#state('follower', frame.point);
      if (frame.point.sequence <= state.point.sequence) {
        if (frame.point.sequence <= state.retainedAfter)
          throw new Error('storage_replication_receipt_compacted');
        const receipt = this.db
          .prepare('SELECT sha256 FROM ' + receiptTable + ' WHERE epoch=? AND seq=?')
          .get(frame.point.epoch, frame.point.sequence);
        if (receipt?.sha256 !== frame.sha256)
          throw new Error('storage_replication_receipt_conflict');
        return state.point;
      }
      if (frame.point.sequence !== state.point.sequence + 1)
        throw new Error('storage_replication_gap');
      const schema = inventory(this.db);
      verifyGuards(this.db, schema);
      if (this.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1)
        throw new Error('storage_replication_foreign_keys_disabled');
      this.db.exec('PRAGMA defer_foreign_keys=ON');
      this.#writable = true;
      try {
        applyPayload(this.db, schema, payload);
      } finally {
        this.#writable = false;
      }
      this.db
        .prepare('INSERT INTO ' + receiptTable + ' VALUES(?,?,?)')
        .run(frame.point.epoch, frame.point.sequence, frame.sha256);
      const retainedAfter = Math.max(state.retainedAfter, frame.point.sequence - receiptLimit);
      if (retainedAfter > state.retainedAfter)
        this.db
          .prepare('DELETE FROM ' + receiptTable + ' WHERE epoch=? AND seq<=?')
          .run(frame.point.epoch, retainedAfter);
      this.db
        .prepare('UPDATE ' + stateTable + ' SET position=?,retained_after=? WHERE singleton=1')
        .run(frame.point.sequence, retainedAfter);
      return frame.point;
    });
  }

  prune(through: StorageReplicationPoint): void {
    this.#requireExclusive();
    requirePoint(through);
    this.#transaction(() => {
      const state = this.#state('primary', through);
      if (through.sequence > state.point.sequence) throw new Error('storage_replication_gap');
      if (through.sequence <= state.retainedAfter) return;
      this.db
        .prepare('DELETE FROM ' + frameTable + ' WHERE epoch=? AND seq<=?')
        .run(through.epoch, through.sequence);
      this.db
        .prepare('UPDATE ' + stateTable + ' SET retained_after=? WHERE singleton=1')
        .run(through.sequence);
    });
  }

  #state(
    role: StorageReplicationState['role'],
    point: StorageReplicationPoint,
  ): StorageReplicationState {
    const state = this.state();
    if (state?.role !== role || state.point.epoch !== point.epoch)
      throw new Error('storage_replication_epoch_mismatch');
    return state;
  }

  #requireExclusive(): void {
    if (!this.exclusive) throw new Error('storage_replication_requires_exclusive');
  }

  async #readOnly<T>(operation: () => T | Promise<T>): Promise<T> {
    const previous = this.db.prepare('PRAGMA query_only').get()?.query_only;
    this.db.exec('PRAGMA query_only=ON');
    try {
      // Preserve transactional reads on a follower without using BEGIN IMMEDIATE.
      this.db.exec('BEGIN');
      const result = await operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.db.exec(previous === 1 ? 'PRAGMA query_only=ON' : 'PRAGMA query_only=OFF');
    }
  }

  #armCommitGate(): void {
    if (this.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1)
      throw new Error('storage_replication_foreign_keys_disabled');
    if (
      !this.db
        .prepare("SELECT 1 FROM temp.sqlite_schema WHERE type='table' AND name=?")
        .get(commitGate)
    ) {
      this.db.exec(
        'CREATE TABLE temp.' +
          commitPermit +
          '(id INTEGER PRIMARY KEY CHECK(id=0));' +
          'CREATE TABLE temp.' +
          commitGate +
          '(id INTEGER PRIMARY KEY CHECK(id=1) REFERENCES ' +
          commitPermit +
          '(id) DEFERRABLE INITIALLY DEFERRED);',
      );
    }
    // The connection-local gate blocks commit without journaling the gate rows in the main WAL.
    this.db.exec('INSERT INTO temp.' + commitGate + ' VALUES(1)');
    if (!this.db.prepare('PRAGMA temp.foreign_key_check(' + commitGate + ')').get())
      throw new Error('storage_replication_commit_gate_unarmed');
  }

  #transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
