import { createHash, type Hash } from 'node:crypto';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import { setImmediate as yieldToRuntime } from 'node:timers/promises';
import { assertDataScope, type DataScope } from '@hh/contracts';
import type { LegacyCollectionRouting } from '@hh/storage/migration';
import { legacyRecordDomain, validateLegacyRecordRouting } from './legacy-record-routing.js';
import { SqliteV2EventRetention } from './event-retention.js';
import {
  columnSql,
  migrationText,
  readMigrationRows,
  sqliteIdentifier,
  type LegacyMigrationRow,
  type LegacyRecordSelection,
  type MigrationCell,
  type MigrationFields,
  type SqliteV1MigrationReader,
} from './legacy-source.js';
import type { SqliteV2File, SqliteV2Layout } from './layout.js';
import type { SqliteV2Domain } from './schema.js';

const dayMs = 24 * 60 * 60 * 1000;
const chunkRows = 512;
const chunkBytes = 16 * 1024 * 1024;

// Parents precede their dependents. Lookup-only products are built after source rows.
const sharedTables = [
  'accounts',
  'account_sessions',
  'account_profiles',
  'account_avatars',
  'local_guest_spaces',
] as const;
const coreTables = [
  'goals',
  'goal_sessions',
  'tasks',
  'task_confirmation_responses',
  'progress',
  'progress_legacy',
] as const;
const statsTables = ['model_usage', 'prompt_capture_enabled', 'prompt_captures'] as const;
const memoryTables = [
  'memory_documents',
  'memory_operations',
  'memory_chunks',
  'memory_vectors',
  'memory_graph',
  'memory_graph_settings',
  'memory_entity_links',
  'memory_fact_links',
  'memory_jobs',
  'memory_extraction_windows',
  'memory_recent_messages',
  'memory_recent_jsonl_imports',
  'memory_recent_jsonl_chunks',
  'memory_fts',
  'memory_recent_fts',
  'memory_recent_jsonl_fts',
] as const;
const derived = ['output_index', 'output_index_scopes'] as const;
const sourceTables = [
  ...sharedTables,
  ...coreTables,
  ...statsTables,
  ...memoryTables,
  'records',
] as const;

export interface SqliteV2MigrationOptions {
  readonly frozenAt?: number;
  readonly onProgress?: (progress: { readonly completed: number }) => void;
  readonly legacyRouting?: LegacyCollectionRouting;
}

export interface SqliteV2MigrationDatasetAudit {
  readonly scope: DataScope | null;
  readonly domain: SqliteV2Domain;
  readonly sourceTable: string;
  readonly targetTable: string;
  readonly partition?: LegacyRecordSelection;
  readonly imported: number;
  readonly archived: number;
  readonly sha256: string;
}

export interface SqliteV2MigrationReport {
  readonly sourceSchema: 34 | 35;
  readonly frozenAt: number;
  readonly datasets: readonly SqliteV2MigrationDatasetAudit[];
}

function cellBytes(cell: MigrationCell): number {
  return cell[0] === 'text' || cell[0] === 'blob' ? cell[1].byteLength : 16;
}

function digestRow(hash: Hash, cells: readonly MigrationCell[]): void {
  for (const [kind, value] of cells) {
    if (kind === 'text' || kind === 'blob') {
      hash.update(kind + ':' + value.byteLength + ':').update(value);
    } else {
      hash.update(kind + ':' + (Object.is(value, -0) ? '-0' : String(value)) + ';');
    }
  }
  hash.update('\n');
}

const emptyMigrationBytes = new Uint8Array(0);

function sqlValue(cell: MigrationCell): SQLInputValue {
  const value = cell[1];
  // Node 22 can rebind SQLite's zero-length byte view as NULL.
  return value instanceof Uint8Array && value.byteLength === 0 ? emptyMigrationBytes : value;
}

function lookup(fields: MigrationFields, row: LegacyMigrationRow, column: string): MigrationCell {
  const value = row.cells[fields.columns.indexOf(column)];
  if (!value) throw new Error('storage_v2_migration_missing_field: ' + column);
  return value;
}

function rowScope(
  fields: MigrationFields,
  row: LegacyMigrationRow,
  columns: readonly [string, string, string],
): DataScope {
  const [tenantId, accountId, agentId] = columns.map((column) =>
    migrationText(lookup(fields, row, column)),
  ) as [string, string, string];
  const scope = { tenantId, accountId, agentId };
  assertDataScope(scope);
  return scope;
}

function sourceTablePlan(source: SqliteV1MigrationReader): ReadonlySet<string> {
  const actual = new Set(source.tables);
  for (const table of sourceTables) {
    if (!actual.has(table) && !(source.schemaVersion === 34 && table === 'local_guest_spaces'))
      throw new Error('storage_v2_migration_missing_source_table: ' + table);
  }
  const supported = new Set<string>([...sourceTables, ...derived, 'sqlite_sequence']);
  for (const table of actual) {
    if (!supported.has(table))
      throw new Error('storage_v2_migration_unknown_source_table: ' + table);
  }
  return actual;
}

class MigrationWrites {
  readonly #pending = new Set<SqliteV2File>();
  #rows = 0;
  #bytes = 0;
  #completed = 0;

  constructor(private readonly progress: SqliteV2MigrationOptions['onProgress']) {}

  begin(file: SqliteV2File): void {
    if (this.#pending.has(file)) return;
    file.database.exec('BEGIN IMMEDIATE');
    this.#pending.add(file);
  }

  advance(cells: readonly MigrationCell[]): boolean {
    this.#rows++;
    this.#completed++;
    for (const cell of cells) this.#bytes += cellBytes(cell);
    return this.#rows >= chunkRows || this.#bytes >= chunkBytes;
  }

  async flush(): Promise<void> {
    for (const file of this.#pending) {
      file.database.exec('COMMIT');
      this.#pending.delete(file);
    }
    if (this.#rows) {
      this.progress?.({ completed: this.#completed });
      this.#rows = this.#bytes = 0;
      await yieldToRuntime();
    }
  }

  rollback(): void {
    for (const file of this.#pending)
      if (file.database.isTransaction) file.database.exec('ROLLBACK');
    this.#pending.clear();
  }
}

class DatasetTransfer {
  #statements = new Map<string, StatementSync>();
  #hash = createHash('sha256');
  #imported = 0;
  #archived = 0;

  constructor(
    private readonly file: SqliteV2File,
    private readonly scope: DataScope | null,
    private readonly sourceTable: string,
    private readonly targetTable: string,
    private readonly fields: MigrationFields,
    private readonly selection?: LegacyRecordSelection,
  ) {}

  insert(cells: readonly MigrationCell[]): void {
    // Bind text as bytes and cast it back inside SQLite, including NUL-containing TEXT.
    const textMask = cells.map(([kind]) => (kind === 'text' ? '1' : '0')).join('');
    let statement = this.#statements.get(textMask);
    if (!statement) {
      statement = this.file.database.prepare(
        'INSERT INTO main.' +
          sqliteIdentifier(this.targetTable) +
          ' (' +
          this.fields.columns.map((column) => columnSql(column)).join(', ') +
          ') VALUES (' +
          cells.map(([kind]) => (kind === 'text' ? 'CAST(? AS TEXT)' : '?')).join(', ') +
          ')',
      );
      this.#statements.set(textMask, statement);
    }
    statement.run(...cells.map(sqlValue));
    digestRow(this.#hash, cells);
    this.#imported++;
  }

  archive(): void {
    this.#archived++;
  }

  async verify(): Promise<SqliteV2MigrationDatasetAudit> {
    const expected = this.#hash.digest('hex');
    const actual = createHash('sha256');
    let verified = 0;
    let bytes = 0;
    for (const { cells } of readMigrationRows(
      this.file.database,
      this.targetTable,
      this.fields,
      this.selection,
    )) {
      digestRow(actual, cells);
      verified++;
      for (const cell of cells) bytes += cellBytes(cell);
      if (verified % chunkRows === 0 || bytes >= chunkBytes) {
        bytes = 0;
        await yieldToRuntime();
      }
    }
    if (verified !== this.#imported || actual.digest('hex') !== expected)
      throw new Error('storage_v2_migration_content_mismatch: ' + this.targetTable);
    return {
      scope: this.scope,
      domain: this.file.domain,
      sourceTable: this.sourceTable,
      targetTable: this.targetTable,
      ...(this.selection && { partition: this.selection }),
      imported: this.#imported,
      archived: this.#archived,
      sha256: expected,
    };
  }
}

class SplitImport {
  readonly #writes;
  readonly #datasets = new Map<SqliteV2File, Map<string, DatasetTransfer>>();
  readonly #retention = new Map<SqliteV2File, SqliteV2EventRetention>();

  constructor(
    private readonly target: SqliteV2Layout,
    private readonly source: SqliteV1MigrationReader,
    private readonly frozenAt: number,
    progress: SqliteV2MigrationOptions['onProgress'],
    private readonly legacyRouting?: LegacyCollectionRouting,
  ) {
    this.#writes = new MigrationWrites(progress);
  }

  async #agent(scope: DataScope) {
    const existing = this.target.getAgent(scope);
    if (existing) return existing;
    // Registration is itself a shared write. Never create a PA during a batch.
    await this.#writes.flush();
    return this.target.ensureAgent(scope);
  }

  #retains(file: SqliteV2File): SqliteV2EventRetention {
    let retention = this.#retention.get(file);
    if (!retention) {
      retention = new SqliteV2EventRetention(file.database);
      this.#retention.set(file, retention);
    }
    return retention;
  }

  #dataset(
    file: SqliteV2File,
    scope: DataScope | null,
    table: string,
    fields: MigrationFields,
    selection?: LegacyRecordSelection,
  ): DatasetTransfer {
    let datasets = this.#datasets.get(file);
    if (!datasets) this.#datasets.set(file, (datasets = new Map()));
    const key = selection ?? table;
    let transfer = datasets.get(key);
    if (!transfer) {
      transfer = new DatasetTransfer(
        file,
        scope,
        table,
        table === 'records' ? file.recordTable : table,
        fields,
        selection,
      );
      datasets.set(key, transfer);
    }
    return transfer;
  }

  async #directory(tenant: string, account: string, raw: string): Promise<void> {
    const directory = JSON.parse(raw) as { agents?: unknown };
    if (!Array.isArray(directory?.agents))
      throw new Error('storage_v2_migration_invalid_agent_directory');
    const seen = new Set<string>();
    for (const entry of directory.agents as unknown[]) {
      const agent = entry as { accountId?: unknown; agentId?: unknown } | null;
      if (
        !agent ||
        agent.accountId !== account ||
        typeof agent.agentId !== 'string' ||
        seen.has(agent.agentId)
      )
        throw new Error('storage_v2_migration_invalid_agent_directory');
      seen.add(agent.agentId);
      await this.#agent({ tenantId: tenant, accountId: account, agentId: agent.agentId });
    }
  }

  async #records(selection: LegacyRecordSelection): Promise<void> {
    const fields = this.source.fields('records');
    for (const row of this.source.rows('records', selection)) {
      const tenant = migrationText(lookup(fields, row, 'tenant'));
      const account = migrationText(lookup(fields, row, 'account'));
      const agent = migrationText(lookup(fields, row, 'agent'));
      const collection = migrationText(lookup(fields, row, 'collection'));
      const id = migrationText(lookup(fields, row, 'id'));
      if (!tenant || !account || !collection || !id)
        throw new Error('storage_v2_migration_invalid_record_identity');
      const sourceScope = { tenantId: tenant, accountId: account, agentId: agent };
      const domain = legacyRecordDomain({ scope: sourceScope, collection, id }, this.legacyRouting);
      const scope = domain === 'shared' ? null : sourceScope;
      const partition = scope ? await this.#agent(scope) : undefined;
      const file = domain === 'shared' ? this.target.shared : partition!.files[domain];
      const transfer = this.#dataset(file, scope, 'records', fields, selection);
      let archived = false;
      if (collection === 'agent_directory_v1') {
        if (id !== 'directory') throw new Error('storage_v2_migration_invalid_agent_directory');
        await this.#directory(tenant, account, migrationText(lookup(fields, row, 'value')));
      } else if (selection === 'event_batches') {
        this.#writes.begin(file);
        archived = this.#retains(file).archiveBatch(
          id,
          migrationText(lookup(fields, row, 'value')),
          this.frozenAt - dayMs,
        );
      } else if (selection === 'event_requests') {
        this.#writes.begin(file);
        archived = this.#retains(file).archiveRequest(id);
      } else if (partition && SqliteV2EventRetention.observes(collection)) {
        this.#writes.begin(partition.files.events);
        this.#retains(partition.files.events).observe(
          collection,
          id,
          migrationText(lookup(fields, row, 'value')),
        );
      }
      if (archived) transfer.archive();
      else {
        this.#writes.begin(file);
        transfer.insert(row.cells);
      }
      if (this.#writes.advance(row.cells)) await this.#writes.flush();
    }
    await this.#writes.flush();
  }

  async #table(domain: SqliteV2Domain, table: string): Promise<void> {
    const fields = this.source.fields(table);
    for (const row of this.source.rows(table)) {
      const scope =
        domain === 'shared'
          ? null
          : (row.indexScope ??
            (table === 'goal_sessions'
              ? this.source.goalScope(migrationText(lookup(fields, row, 'goal_id')))
              : rowScope(
                  fields,
                  row,
                  domain === 'core'
                    ? ['tenant_id', 'account_id', 'agent_id']
                    : ['tenant', 'account', 'agent'],
                )));
      const file =
        domain === 'shared' ? this.target.shared : (await this.#agent(scope!)).files[domain];
      this.#writes.begin(file);
      this.#dataset(file, scope, table, fields).insert(row.cells);
      if (this.#writes.advance(row.cells)) await this.#writes.flush();
    }
    await this.#writes.flush();
  }

  #finishProjections(sourceHasSequence: boolean): void {
    let sequence: bigint | undefined;
    if (sourceHasSequence) {
      const fields = this.source.fields('sqlite_sequence');
      for (const row of this.source.rows('sqlite_sequence')) {
        if (migrationText(lookup(fields, row, 'name')) !== 'memory_recent_jsonl_chunks')
          throw new Error('storage_v2_migration_unknown_sequence');
        const value = lookup(fields, row, 'seq');
        if (value[0] !== 'integer' || value[1] < 0n || sequence !== undefined)
          throw new Error('storage_v2_migration_invalid_sequence');
        sequence = value[1];
      }
    }
    for (const { files } of this.target.listAgents()) {
      const { database } = files.core;
      const indexed = database
        .prepare("SELECT count(*) AS n FROM pa_core_records WHERE collection='output-requests'")
        .get()?.n;
      if (database.prepare('SELECT count(*) AS n FROM output_index').get()?.n !== indexed)
        throw new Error('storage_v2_migration_output_projection_mismatch');
      if (indexed)
        database.exec(
          "INSERT OR IGNORE INTO output_index_scopes SELECT DISTINCT tenant,account,agent FROM pa_core_records WHERE collection='output-requests'",
        );
      if (sequence !== undefined) {
        const memory = files.memory.database;
        const current = memory.prepare(
          "SELECT seq FROM sqlite_sequence WHERE name='memory_recent_jsonl_chunks'",
        );
        current.setReadBigInts(true);
        const used = current.get()?.seq;
        if (typeof used === 'bigint' && used > sequence)
          throw new Error('storage_v2_migration_invalid_sequence');
        memory.exec("DELETE FROM sqlite_sequence WHERE name='memory_recent_jsonl_chunks'");
        memory
          .prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('memory_recent_jsonl_chunks',?)")
          .run(sequence);
      }
    }
  }

  async run(tables: ReadonlySet<string>): Promise<SqliteV2MigrationDatasetAudit[]> {
    try {
      for (const table of sharedTables) if (tables.has(table)) await this.#table('shared', table);
      for (const table of coreTables) await this.#table('core', table);
      for (const table of statsTables) await this.#table('stats', table);
      for (const table of memoryTables) await this.#table('memory', table);
      await this.#records('business');
      await this.#records('event_batches');
      await this.#records('event_requests');
      this.#finishProjections(tables.has('sqlite_sequence'));
      const result = [];
      for (const datasets of this.#datasets.values())
        for (const dataset of datasets.values()) result.push(await dataset.verify());
      await this.target.check();
      const files = [
        this.target.shared,
        ...this.target.listAgents().flatMap(({ files }) => Object.values(files)),
      ];
      for (const { database } of files) {
        if (
          database.prepare('PRAGMA main.quick_check').get()?.quick_check !== 'ok' ||
          database.prepare('PRAGMA main.foreign_key_check').get()
        )
          throw new Error('storage_v2_migration_integrity_check_failed');
        await yieldToRuntime();
      }
      return result;
    } catch (error) {
      this.#writes.rollback();
      throw error;
    } finally {
      for (const retention of this.#retention.values()) retention.close();
    }
  }
}

/** Populate a fresh, operation-owned layout that has not yet been published. */
export async function importSqliteV1Data(
  target: SqliteV2Layout,
  source: SqliteV1MigrationReader,
  options: SqliteV2MigrationOptions = {},
): Promise<SqliteV2MigrationReport> {
  const frozenAt = options.frozenAt ?? Date.now();
  if (!Number.isSafeInteger(frozenAt) || frozenAt < 0)
    throw new Error('storage_v2_migration_invalid_frozen_time');
  validateLegacyRecordRouting(options.legacyRouting);
  const tables = sourceTablePlan(source);
  if (
    target.listAgents().length ||
    [...sharedTables, target.shared.recordTable].some((table) =>
      target.shared.database
        .prepare('SELECT 1 FROM main.' + sqliteIdentifier(table) + ' LIMIT 1')
        .get(),
    )
  )
    throw new Error('storage_v2_migration_target_not_empty');
  const datasets = await new SplitImport(
    target,
    source,
    frozenAt,
    options.onProgress,
    options.legacyRouting,
  ).run(tables);
  return { sourceSchema: source.schemaVersion, frozenAt, datasets };
}
