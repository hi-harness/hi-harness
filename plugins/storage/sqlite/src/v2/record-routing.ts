import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  ApplicationError,
  type AccountRequestContext,
  type Page,
  type PageQuery,
} from '@hh/contracts';
import type { StorageTransaction, StoredRecord } from '@hh/storage';
import { createRecordCache, sqliteRecordOperations } from '../sqlite/records.js';
import { collectionDomains, recordDomain } from './collection-route.js';
import { sqliteV2Files, type SqliteV2Domain } from './schema.js';
import { runFile, writeFile } from './file-execution.js';
import type { SqliteV2File } from './layout.js';

export interface SqliteV2Execution {
  run<T>(file: SqliteV2File, operation: () => T | Promise<T>): Promise<T>;
  write<T>(file: SqliteV2File, operation: () => Promise<T>): Promise<T>;
}

export function createSqliteV2Execution(): SqliteV2Execution {
  return {
    run: runFile,
    write: writeFile,
  };
}

type RecordOperations = ReturnType<typeof sqliteRecordOperations>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function version(database: DatabaseSync): number {
  return Number(database.prepare('PRAGMA data_version').get()?.['data_version']);
}

function snapshot(file: SqliteV2File, context: AccountRequestContext, agent: string) {
  const database = new DatabaseSync(file.path, { readOnly: true });
  let baseline: number;
  try {
    baseline = version(database);
    database.exec('BEGIN');
    database.prepare(`SELECT 1 FROM ${file.recordTable} LIMIT 1`).get();
  } catch (error) {
    database.close();
    throw error;
  }
  const operations = sqliteRecordOperations(
    database,
    context,
    agent,
    createRecordCache(),
    file.recordTable,
  );
  let closed = false;
  return {
    transaction: operations.transaction,
    validate() {
      database.exec('COMMIT');
      if (baseline !== version(database))
        throw new ApplicationError('conflict', 'Storage changed during a scoped transaction');
    },
    close() {
      if (closed) return;
      closed = true;
      operations.close();
      database.close();
    },
  };
}

export function pinRecordSnapshots(
  files: readonly SqliteV2File[],
  context: AccountRequestContext,
  agent: string,
) {
  const snapshots = new Map<SqliteV2File, ReturnType<typeof snapshot>>();
  try {
    for (const file of files) snapshots.set(file, snapshot(file, context, agent));
    return snapshots;
  } catch (error) {
    for (const read of snapshots.values()) read.close();
    throw error;
  }
}

function agentCreationId(context: AccountRequestContext, creationKey: string): string {
  if (!/^[a-f0-9]{64}$/.test(creationKey)) throw new Error('storage_v2_invalid_agent_creation_key');
  // UUID version 8 preserves the directory's ID format while allowing the same
  // account and client request to resume an unpublished private PA allocation.
  const id = createHash('sha256')
    .update(
      JSON.stringify([
        'hh.sqlite-v2.agent-creation',
        context.scope.tenantId,
        context.scope.accountId,
        creationKey,
      ]),
    )
    .digest()
    .subarray(0, 16);
  id[6] = (id[6]! & 15) | 128;
  id[8] = (id[8]! & 63) | 128;
  const hex = id.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function combinePages<T>(
  pages: readonly Page<StoredRecord<T>>[],
  query: PageQuery,
): Page<StoredRecord<T>> {
  const rows = pages
    .flatMap(({ items }) => items)
    .sort((first, second) => Buffer.compare(Buffer.from(first.id), Buffer.from(second.id)));
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items,
    ...((rows.length > query.limit || pages.some(({ nextCursor }) => nextCursor)) &&
      last && { nextCursor: last.id }),
  };
}

/** WAL transactions may write one file. Other domains are read from their own snapshots. */
export async function routeRecordTransaction<T>(
  context: AccountRequestContext,
  agent: string,
  resolveFile: (domain: SqliteV2Domain) => SqliteV2File,
  execution: SqliteV2Execution,
  operation: (tx: StorageTransaction) => Promise<T>,
  beforePut?: (collection: string, value: unknown) => Promise<void>,
  pinnedReads?: ReturnType<typeof pinRecordSnapshots>,
): Promise<T> {
  const reads = pinnedReads ?? new Map<SqliteV2File, ReturnType<typeof snapshot>>();
  type Decision = { ok: true } | { ok: false; error: unknown };
  let writer:
    | {
        file: SqliteV2File;
        ready: Promise<StorageTransaction>;
        completed: Promise<void>;
        finish: (decision: Decision) => void;
      }
    | undefined;
  let active = true;
  function check() {
    if (!active) throw new Error('transaction_closed');
  }
  async function select(domain: SqliteV2Domain, mutating = false) {
    check();
    if (typeof domain !== 'string' || !Object.hasOwn(sqliteV2Files, domain))
      throw new Error('storage_v2_invalid_record_domain');
    if ((domain === 'shared') !== !agent) throw new Error('storage_v2_invalid_collection_scope');
    const file = resolveFile(domain);
    if (writer?.file === file) return writer.ready;
    if (mutating && pinnedReads) throw new Error('storage_v2_diagnostics_read_only');
    if (!mutating) {
      const existing = reads.get(file);
      if (existing) return existing.transaction;
      const opened = snapshot(file, context, agent);
      reads.set(file, opened);
      return opened.transaction;
    }
    if (writer) throw new Error('storage_v2_cross_file_write_requires_handoff');
    const ready = deferred<StorageTransaction>();
    const decision = deferred<Decision>();
    const completed = execution.write(file, async () => {
      // A conflicting write between a read and write changes the reader's data version.
      // The write transaction already owns this file when the version is validated.
      const previous = reads.get(file);
      if (previous) {
        try {
          previous.validate();
        } finally {
          previous.close();
          reads.delete(file);
        }
      }
      const operations: RecordOperations = sqliteRecordOperations(
        file.database,
        context,
        agent,
        createRecordCache(),
        file.recordTable,
      );
      try {
        ready.resolve(operations.transaction);
        const result = await decision.promise;
        if (!result.ok) throw result.error;
      } finally {
        operations.close();
      }
    });
    void completed.catch(ready.reject);
    writer = { file, ready: ready.promise, completed, finish: decision.resolve };
    return writer.ready;
  }
  const read = (collection: string, id: string, domain?: SqliteV2Domain) =>
    select(domain === undefined ? recordDomain(agent, collection, id) : domain);
  const write = (collection: string, id: string, domain?: SqliteV2Domain) =>
    select(domain === undefined ? recordDomain(agent, collection, id) : domain, true);
  const tx: StorageTransaction = {
    ...(!agent && {
      agentIdForCreation(creationKey: string) {
        check();
        return agentCreationId(context, creationKey);
      },
    }),
    async eventInboxTargets(query) {
      return (await select('events')).eventInboxTargets(query);
    },
    async eventInboxPage(query) {
      return (await select('events')).eventInboxPage(query);
    },
    async eventDeliveryPage(query) {
      return (await select('events')).eventDeliveryPage(query);
    },
    async eventOutstanding(id) {
      return (await select('events')).eventOutstanding(id);
    },
    async *diagnosticRows<U>(
      collection: Parameters<StorageTransaction['diagnosticRows']>[0],
      range: Parameters<StorageTransaction['diagnosticRows']>[1],
      signal?: AbortSignal,
    ) {
      yield* (await select(recordDomain(agent, collection, ''))).diagnosticRows<U>(
        collection,
        range,
        signal,
      );
    },
    async outputReservations(principal, since, except) {
      return (await select('core', true)).outputReservations(principal, since, except);
    },
    async outputIds(principal, query) {
      return (await select('core', true)).outputIds(principal, query);
    },
    async activeFollowups<U>(principal: string, conversationId: string) {
      return (await select('core')).activeFollowups<U>(principal, conversationId);
    },
    async followupStatus(...args) {
      return (await select('core')).followupStatus(...args);
    },
    async conversationRows<U>(query: Parameters<StorageTransaction['conversationRows']>[0]) {
      return (await select('conversations')).conversationRows<U>(query);
    },
    async lastConversationMessageSeq(id) {
      return (await select('conversations')).lastConversationMessageSeq(id);
    },
    async getConversationRuns(ids) {
      return (await select('conversations')).getConversationRuns(ids);
    },
    async getMany<U>(collection: string, ids: readonly string[], domain?: SqliteV2Domain) {
      if (domain !== undefined) return (await select(domain)).getMany<U>(collection, ids);
      const domains = collectionDomains(agent, collection);
      if (domains.length === 1) return (await select(domains[0]!)).getMany<U>(collection, ids);
      const rows = await Promise.all(
        domains.map(async (domain) =>
          (await select(domain)).getMany<U>(
            collection,
            ids.filter((id) => recordDomain(agent, collection, id) === domain),
          ),
        ),
      );
      const byId = new Map(rows.flat().map((row) => [row.id, row]));
      return ids.flatMap((id) => byId.get(id) ?? []);
    },
    async wikiPage(query) {
      return (await select('memory')).wikiPage!(query);
    },
    async searchEvents(query) {
      return (await select('events')).searchEvents(query);
    },
    async listScheduleTiming(query) {
      return (await select('core')).listScheduleTiming(query);
    },
    async listSchedules<U>(query: Parameters<StorageTransaction['listSchedules']>[0]) {
      return (await select('core')).listSchedules<U>(query);
    },
    async canReuse(collection, id, revision, domain) {
      return (await read(collection, id, domain)).canReuse(collection, id, revision);
    },
    async get<U>(collection: string, id: string, domain?: SqliteV2Domain) {
      return (await read(collection, id, domain)).get<U>(collection, id);
    },
    async getForUpdate<U>(collection: string, id: string, domain?: SqliteV2Domain) {
      const targetDomain = domain === undefined ? recordDomain(agent, collection, id) : domain;
      // Agent directory updates provision files before the shared write transaction.
      if (beforePut && targetDomain === 'shared' && collection === 'agent_directory_v1')
        throw new Error('storage_v2_agent_directory_locked_read_unsupported');
      return (await select(targetDomain, true)).get<U>(collection, id);
    },
    async getItem<U, R>(
      collection: string,
      id: string,
      selector: (value: U, key: string) => R,
      key: string,
      domain?: SqliteV2Domain,
    ) {
      return (await read(collection, id, domain)).getItem(collection, id, selector, key);
    },
    async list<U>(collection: string, query: PageQuery, domain?: SqliteV2Domain) {
      if (domain !== undefined) return (await select(domain)).list<U>(collection, query);
      const domains = collectionDomains(agent, collection);
      const pages = await Promise.all(
        domains.map(async (domain) => (await select(domain)).list<U>(collection, query)),
      );
      return pages.length === 1 ? pages[0]! : combinePages(pages, query);
    },
    async delete(collection, id, domain) {
      return (await write(collection, id, domain)).delete(collection, id);
    },
    async put<U>(
      collection: string,
      input: { id: string; expectedRevision: number | null; value: U },
      domain?: SqliteV2Domain,
    ) {
      const targetDomain =
        domain === undefined ? recordDomain(agent, collection, input.id) : domain;
      if (beforePut && targetDomain === 'shared' && collection === 'agent_directory_v1') {
        if (writer) throw new Error('storage_v2_agent_provision_requires_new_transaction');
        const file = resolveFile('shared');
        const previous = reads.get(file);
        if (previous) {
          try {
            previous.validate();
          } finally {
            previous.close();
            reads.delete(file);
          }
        }
        // Provision before opening the shared write transaction. The directory CAS still
        // rechecks its revision, so a rival edit cannot publish a stale directory.
        await beforePut(collection, input.value);
      }
      const selected = await select(targetDomain, true);
      return selected.put(collection, input);
    },
    async appendOutbox(input) {
      return (await select('core', true)).appendOutbox(input);
    },
  };
  try {
    const result = await operation(tx);
    writer?.finish({ ok: true });
    await writer?.completed;
    return result;
  } catch (error) {
    writer?.finish({ ok: false, error });
    await writer?.completed.catch(() => {});
    throw error;
  } finally {
    active = false;
    for (const read of reads.values()) read.close();
  }
}
