import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { dataScopeKey, type DataScope } from '@hh/contracts';
import {
  acquirePrivateProcessOwner,
  allocateIdentifiedPrivateFile,
  identifyPrivateFile,
  listPrivateDirectoryEntries,
  privateFileAllocationReceipt,
  readPrivateBytesFile,
  resolvePrivateDirectory,
} from '@hh/fs';
import { MissingStorageDataError } from '@hh/storage/backend';
import {
  checkSqliteV2Schema,
  initializeSqliteV2Schema,
  sqliteV2AgentDomains,
  sqliteV2Files,
  sqliteV2SchemaVersion,
  type SqliteV2AgentDomain,
  type SqliteV2Domain,
} from './schema.js';

export { sqliteV2AgentDomains, sqliteV2Files, type SqliteV2AgentDomain, type SqliteV2Domain };

interface FileIdentity {
  readonly location: string;
  readonly fileKey: string;
}

export interface SqliteV2File {
  readonly domain: SqliteV2Domain;
  readonly path: string;
  readonly recordTable: (typeof sqliteV2Files)[SqliteV2Domain]['recordTable'];
  readonly identity: FileIdentity;
  readonly database: DatabaseSync;
}

export interface SqliteV2Agent {
  readonly scope: DataScope;
  readonly directory: string;
  readonly files: Readonly<Record<SqliteV2AgentDomain, SqliteV2File>>;
}

type AgentFileKeys = Record<SqliteV2AgentDomain, string>;
type LayoutMode = 'create' | 'reopen';

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

async function requireStorageFile(path: string): Promise<FileIdentity> {
  const identity = await identifyPrivateFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new MissingStorageDataError({ cause: error });
    throw error;
  });
  if (identity.location !== path || !identity.fileKey)
    throw new Error('SQLite v2 file has no stable private identity');
  return { ...identity, fileKey: identity.fileKey };
}

async function requireSameFile(expected: FileIdentity): Promise<void> {
  if ((await requireStorageFile(expected.location)).fileKey !== expected.fileKey)
    throw new Error('SQLite v2 file identity changed');
}

async function readAllocationId(identity: FileIdentity): Promise<string> {
  const path = identity.location;
  const markerPath = join(dirname(path), `.${basename(path)}.ownership`);
  await requireStorageFile(markerPath);
  const marker = await readPrivateBytesFile(markerPath, 8192);
  const content = Buffer.from(marker?.bytes ?? []).toString('utf8');
  const receipt: unknown = JSON.parse(content);
  if (
    !receipt ||
    typeof receipt !== 'object' ||
    !('operationId' in receipt) ||
    typeof receipt.operationId !== 'string' ||
    !receipt.operationId ||
    content !== privateFileAllocationReceipt(receipt.operationId, identity)
  )
    throw new Error('Invalid SQLite v2 allocation receipt');
  return receipt.operationId;
}

async function openFile(
  identity: FileIdentity,
  domain: SqliteV2Domain,
  initialization?: string,
): Promise<SqliteV2File> {
  await requireSameFile(identity);
  const url = pathToFileURL(identity.location);
  // A removed file must never be recreated by a SQLite open.
  url.searchParams.set('mode', 'rw');
  const database = new DatabaseSync(url, { enableForeignKeyConstraints: true });
  try {
    await requireSameFile(identity);
    if (initialization === undefined) checkSqliteV2Schema(database, domain);
    database.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL;');
    if (database.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal')
      throw new Error('SQLite v2 requires WAL mode');
    if (initialization !== undefined) initializeSqliteV2Schema(database, domain, initialization);
    return {
      identity,
      domain,
      path: identity.location,
      recordTable: sqliteV2Files[domain].recordTable,
      database,
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

async function allocateFile(
  root: string,
  segments: readonly string[],
  domain: SqliteV2Domain,
  allocationId: string,
): Promise<SqliteV2File> {
  const { name } = sqliteV2Files[domain];
  const identity = await allocateIdentifiedPrivateFile(root, segments, name, allocationId, [
    `${name}-wal`,
    `${name}-shm`,
    `${name}-journal`,
  ]);
  return openFile(identity, domain, allocationId);
}

function parseAgentFileKeys(text: string): AgentFileKeys {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid SQLite v2 PA file inventory');
  const entries = Object.entries(value);
  if (
    entries.length !== sqliteV2AgentDomains.length ||
    sqliteV2AgentDomains.some(
      (domain) => !entries.some(([name, key]) => name === domain && typeof key === 'string' && key),
    )
  )
    throw new Error('Invalid SQLite v2 PA file inventory');
  return value as AgentFileKeys;
}

function closeFiles(files: readonly SqliteV2File[]) {
  const errors: unknown[] = [];
  for (const { database } of files) {
    if (database.isOpen) {
      try {
        database.close();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Failed to close SQLite v2 files');
}

export class SqliteV2Layout {
  readonly schemaVersion = sqliteV2SchemaVersion;
  readonly #agents = new Map<string, SqliteV2Agent>();
  #tail: Promise<unknown> = Promise.resolve();
  #closing: Promise<void> | undefined;
  #closed = false;

  private constructor(
    readonly root: string,
    readonly shared: SqliteV2File,
    private readonly allocationId: string,
    private readonly releaseOwner: () => Promise<void>,
  ) {}

  static async open(path: string, mode: LayoutMode, operationId?: string): Promise<SqliteV2Layout> {
    const root = await requirePrivateRoot(path, mode);
    const releaseOwner = await acquirePrivateProcessOwner(join(root, '.open-owners'));
    let shared: SqliteV2File | undefined;
    let layout: SqliteV2Layout | undefined;
    try {
      let allocationId: string;
      const { name } = sqliteV2Files.shared;
      if (mode === 'create') {
        allocationId = operationId ?? `sqlite-v2:${digest(root)}`;
        const entries = await listPrivateDirectoryEntries(root);
        if (
          !entries.includes(name) &&
          !entries.includes(`.${name}.ownership`) &&
          entries.some(
            (entry) => entry !== '.open-owners' && !/^\.allocation-[0-9a-f]{64}$/.test(entry),
          )
        )
          throw new Error('SQLite v2 root already contains unowned files');
        shared = await allocateFile(root, [], 'shared', allocationId);
      } else {
        const identity = await requireStorageFile(join(root, name));
        allocationId = await readAllocationId(identity);
        if (operationId !== undefined && operationId !== allocationId)
          throw new Error('SQLite v2 allocation ID changed');
        shared = await openFile(identity, 'shared');
      }
      const metadata = shared.database
        .prepare('SELECT allocation_id FROM storage_metadata WHERE id=1')
        .get();
      if (metadata?.allocation_id !== allocationId)
        throw new Error('SQLite v2 allocation metadata changed');
      layout = new SqliteV2Layout(root, shared, allocationId, releaseOwner);
      await layout.#openAgents();
      await layout.check();
      return layout;
    } catch (error) {
      try {
        if (layout) {
          await layout.close();
        } else {
          if (shared) closeFiles([shared]);
          await releaseOwner();
        }
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Failed to open and close SQLite v2 layout',
        );
      }
      throw error;
    }
  }

  async #openAgents(): Promise<void> {
    const registrations = this.shared.database
      .prepare(
        'SELECT tenant, account, agent, file_keys FROM hh_storage_v2_agents ORDER BY tenant, account, agent',
      )
      .all();
    for (const row of registrations) {
      if (
        typeof row.tenant !== 'string' ||
        typeof row.account !== 'string' ||
        typeof row.agent !== 'string' ||
        (row.file_keys !== null && typeof row.file_keys !== 'string')
      )
        throw new Error('Invalid SQLite v2 PA registration');
      const scope = { tenantId: row.tenant, accountId: row.account, agentId: row.agent };
      await this.#openAgent(
        scope,
        row.file_keys === null ? undefined : parseAgentFileKeys(row.file_keys),
      );
    }
  }

  listAgents(): readonly SqliteV2Agent[] {
    return [...this.#agents.values()];
  }

  getAgent(scope: DataScope): SqliteV2Agent | undefined {
    return this.#agents.get(dataScopeKey(scope));
  }

  ensureAgent(scope: DataScope): Promise<SqliteV2Agent> {
    // Keep the reservation and all durable identities tied to the same validated scope.
    const stableScope = Object.freeze({ ...scope });
    const key = dataScopeKey(stableScope);
    return this.#enqueue(async () => {
      const existing = this.#agents.get(key);
      if (existing) return existing;
      const database = this.shared.database;
      if (database.isTransaction)
        throw new Error('Cannot provision a PA inside a shared transaction');
      database
        .prepare(
          'INSERT OR IGNORE INTO hh_storage_v2_agents (tenant, account, agent) VALUES (?, ?, ?)',
        )
        .run(stableScope.tenantId, stableScope.accountId, stableScope.agentId);
      const row = database
        .prepare(
          'SELECT file_keys FROM hh_storage_v2_agents WHERE tenant=? AND account=? AND agent=?',
        )
        .get(stableScope.tenantId, stableScope.accountId, stableScope.agentId);
      if (!row || (row.file_keys !== null && typeof row.file_keys !== 'string'))
        throw new Error('Invalid SQLite v2 PA registration');
      return this.#openAgent(
        stableScope,
        row.file_keys === null ? undefined : parseAgentFileKeys(row.file_keys),
      );
    });
  }

  async #openAgent(scope: DataScope, fileKeys?: AgentFileKeys): Promise<SqliteV2Agent> {
    const key = dataScopeKey(scope);
    const directoryName = `pa-${digest(key)}`;
    const directory = join(this.root, directoryName);
    const operationId = `${this.allocationId}:${directoryName}`;
    const opened: Partial<Record<SqliteV2AgentDomain, SqliteV2File>> = {};
    try {
      for (const domain of sqliteV2AgentDomains) {
        if (fileKeys) {
          const path = join(directory, sqliteV2Files[domain].name);
          const identity = { location: path, fileKey: fileKeys[domain] };
          opened[domain] = await openFile(identity, domain);
        } else {
          opened[domain] = await allocateFile(this.root, [directoryName], domain, operationId);
        }
      }
      const files = opened as Readonly<Record<SqliteV2AgentDomain, SqliteV2File>>;
      if (!fileKeys) {
        const syncedKeys = Object.fromEntries(
          sqliteV2AgentDomains.map((domain) => [domain, files[domain].identity.fileKey]),
        );
        const database = this.shared.database;
        if (database.isTransaction)
          throw new Error('Cannot publish a PA inside a shared transaction');
        const result = database
          .prepare(
            'UPDATE hh_storage_v2_agents SET file_keys=? WHERE tenant=? AND account=? AND agent=? AND file_keys IS NULL',
          )
          .run(JSON.stringify(syncedKeys), scope.tenantId, scope.accountId, scope.agentId);
        if (result.changes !== 1) throw new Error('SQLite v2 PA registration changed');
      }
      const agent = Object.freeze({
        scope: Object.freeze({ ...scope }),
        directory,
        files: Object.freeze(files),
      });
      this.#agents.set(key, agent);
      return agent;
    } catch (error) {
      closeFiles(Object.values(opened));
      throw error;
    }
  }

  check(): Promise<void> {
    return this.#enqueue(async () => {
      for (const file of this.#files()) {
        await requireSameFile(file.identity);
        checkSqliteV2Schema(file.database, file.domain);
      }
    });
  }

  #files() {
    return [this.shared, ...this.listAgents().flatMap((agent) => Object.values(agent.files))];
  }

  #enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    if (this.#closed) return Promise.reject(new Error('storage_closed'));
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => {});
    return result;
  }

  close(): Promise<void> {
    this.#closed = true;
    return (this.#closing ??= this.#tail
      .then(async () => {
        closeFiles(this.#files());
        await this.releaseOwner();
      })
      .catch((error: unknown) => {
        this.#closing = undefined;
        throw error;
      }));
  }
}

function requirePrivateRoot(root: string, mode: LayoutMode): Promise<string> {
  return resolvePrivateDirectory(root, { create: mode === 'create' }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new MissingStorageDataError({ cause: error });
      throw error;
    },
  );
}

/** The managed create request supplies the same allocation ID when an unpublished copy is retried. */
export function openSqliteV2Layout(
  path: string,
  mode: LayoutMode,
  operationId?: string,
): Promise<SqliteV2Layout> {
  return SqliteV2Layout.open(path, mode, operationId);
}
