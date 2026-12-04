import type { RecordTable } from './record-table.js';
import { beginTransaction } from '@hh/sqlite-replication';
import { eventQueueQueries } from './event-queues.js';
import { seedOutputIndex } from './migrations/0029-output-index.js';
import { conversationRows } from './conversation-rows.js';
import { diagnosticPredicate } from './migrations/0028-diagnostic-time.js';
import type { ConversationRowQuery, DiagnosticCollection } from '@hh/storage';
import { searchEvents } from './event-search.js';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ConversationRun,
  DiagnosticRange,
  ConversationRunDetail,
  PageQuery,
  AccountRequestContext,
} from '@hh/contracts';
import type {
  StoredRecord,
  StorageTransaction,
  StoredScheduleQuery,
  ScheduleTiming,
} from '@hh/storage';
import { ApplicationError } from '@hh/contracts';

type Selector = (value: never, key: string) => unknown;
interface CachedRecord {
  revision: number;
  json: string;
  items: Map<Selector, Map<string, string>>;
  bytes: number;
  count: number;
}

/** Connection-local strings only: callers never receive cached object references. */
export function createRecordCache() {
  const entries = new Map<string, CachedRecord>();
  const maxBytes = 64 * 1024 * 1024;
  const maxCount = 2048;
  let bytes = 0;
  let count = 0;
  let dataVersion: number | undefined;
  function remove(key: string) {
    const entry = entries.get(key);
    if (!entry) return;
    bytes -= entry.bytes;
    count -= entry.count;
    entries.delete(key);
  }
  function trim() {
    while (bytes > maxBytes || count > maxCount) remove(entries.keys().next().value!);
  }
  function clear() {
    entries.clear();
    bytes = count = 0;
  }
  return {
    clear,
    remove,
    checkExternalWrites(db: DatabaseSync) {
      const current = Number(db.prepare('PRAGMA data_version').get()!['data_version']);
      if (dataVersion !== current) clear();
      dataVersion = current;
    },
    get(key: string) {
      const entry = entries.get(key);
      if (entry) {
        entries.delete(key);
        entries.set(key, entry);
      }
      return entry;
    },
    add(key: string, revision: number, json: string) {
      const entry: CachedRecord = {
        revision,
        json,
        items: new Map(),
        bytes: 2 * (key.length + json.length),
        count: 1,
      };
      remove(key);
      if (entry.bytes <= maxBytes) {
        entries.set(key, entry);
        bytes += entry.bytes;
        count++;
        trim();
      }
      return entry;
    },
    addItem(key: string, entry: CachedRecord, selector: Selector, itemKey: string, json: string) {
      if (entries.get(key) !== entry) return;
      const added = 2 * (itemKey.length + json.length);
      // Evict the whole record, rather than retain an oversized partial bucket.
      if (entry.bytes + added > maxBytes || entry.count + 1 > maxCount) {
        remove(key);
        return;
      }
      let items = entry.items.get(selector);
      if (!items) entry.items.set(selector, (items = new Map()));
      items.set(itemKey, json);
      entry.bytes += added;
      entry.count++;
      bytes += added;
      count++;
      trim();
    },
  };
}

export function sqliteRecordOperations(
  db: DatabaseSync,
  context: AccountRequestContext,
  agentId: string,
  cache: ReturnType<typeof createRecordCache>,
  table: RecordTable = 'records',
) {
  const scope = [context.scope.tenantId, context.scope.accountId, agentId];
  const touched = new Set<string>();
  const recordKey = (collection: string, id: string) => JSON.stringify([...scope, collection, id]);
  let active = true;
  const check = () => {
    if (!active) throw new Error('transaction_closed');
  };
  const decode = <T>(row: Record<string, unknown>): StoredRecord<T> => ({
    id: String(row['id']),
    revision: Number(row['revision']),
    value: JSON.parse(String(row['value'])) as T,
  });
  function load(collection: string, id: string) {
    const key = recordKey(collection, id);
    const skipCache = touched.has(key);
    const cached = skipCache ? undefined : cache.get(key);
    if (cached) {
      const row = db
        .prepare(
          `SELECT revision FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id=?`,
        )
        .get(...scope, collection, id);
      if (row && Number(row['revision']) === cached.revision) return cached;
      cache.remove(key);
      if (!row) return null;
    }
    const row = db
      .prepare(
        `SELECT revision, value FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id=?`,
      )
      .get(...scope, collection, id);
    if (!row) return null;
    const revision = Number(row['revision']);
    const json = String(row['value']);
    // Never publish data written inside this transaction: it can still roll back.
    return skipCache
      ? { revision, json, items: new Map<Selector, Map<string, string>>(), bytes: 0, count: 0 }
      : cache.add(key, revision, json);
  }
  function invalidate(collection: string, id: string) {
    const key = recordKey(collection, id);
    touched.add(key);
    cache.remove(key);
  }
  function scheduleRows(query: StoredScheduleQuery, timing: boolean) {
    check();
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200)
      throw new ApplicationError('invalid_request', 'Invalid page size');
    const columns = timing
      ? `id, json_extract(value, '$.state') AS state,
         json_extract(value, '$.nextFireAt') AS next_fire,
         json_extract(value, '$.pending.retryAt') AS pending_at,
         json_extract(value, '$.pending.parked') AS parked,
         json_extract(value, '$.pending.delivery.target') AS target`
      : 'id, revision, value';
    const ownerScope = `tenant=? AND account=? AND agent=? AND collection='schedules'
      AND json_extract(value, '$.ownerPrincipalId')=?`;
    const ownerArgs = [...scope, query.ownerPrincipalId];
    const createdAt = "json_extract(value, '$.createdAt')";
    // Old display cursors and tool calls continue paging in creation order.
    const displayCursor =
      !timing && query.groupForDisplay && query.cursor?.match(/^([0-3])\.(.+)$/);
    const grouped = !timing && query.groupForDisplay && (!query.cursor || displayCursor);
    const groupRank = `CASE json_extract(value, '$.state')
      WHEN 'active' THEN CASE json_extract(value, '$.rule.kind') WHEN 'once' THEN 3 ELSE 2 END
      WHEN 'paused' THEN 1 ELSE 0 END`;
    // Carry the original group across pages: the cursor schedule can be paused or deleted.
    const afterCursor = timing
      ? 'id > ?'
      : `(${grouped ? groupRank + ', ' : ''}${createdAt}, id) <
         (SELECT ${grouped ? '?, ' : ''}${createdAt}, id FROM ${table} WHERE ${ownerScope} AND id=?)`;
    return db
      .prepare(
        `SELECT ${columns}${grouped ? ', ' + groupRank + ' AS schedule_group' : ''} FROM ${table} INDEXED BY records_schedule_timing
      WHERE ${ownerScope}
      ${timing ? '' : "AND coalesce(json_extract(value, '$.deleted'), 0)=0"}
      ${query.cursor ? `AND ${afterCursor}` : ''}
      ${query.state && query.state !== 'all' ? "AND json_extract(value, '$.state')=?" : ''}
      ${query.goalId ? "AND json_extract(value, '$.source.goalId')=?" : ''}
      ORDER BY ${grouped ? 'schedule_group DESC, ' : ''}${timing ? 'id' : `${createdAt} DESC, id DESC`} LIMIT ?`,
      )
      .all(
        ...ownerArgs,
        ...(displayCursor ? [Number(displayCursor[1])] : []),
        ...(query.cursor && !timing ? ownerArgs : []),
        ...(query.cursor ? [displayCursor ? displayCursor[2]! : query.cursor] : []),
        ...(query.state && query.state !== 'all' ? [query.state] : []),
        ...(query.goalId ? [query.goalId] : []),
        query.limit + 1,
      );
  }
  function ensureOutputIndex() {
    if (
      !db
        .prepare('SELECT 1 FROM output_index_scopes WHERE tenant=? AND account=? AND agent=?')
        .get(...scope)
    ) {
      db.prepare(seedOutputIndex.replace('FROM records ', `FROM ${table} `)).run(...scope);
      db.prepare('INSERT INTO output_index_scopes VALUES(?,?,?)').run(...scope);
    }
  }
  const transaction = {
    ...eventQueueQueries(db, scope, check, table),
    async outputReservations(principal, since, except) {
      check();
      ensureOutputIndex();
      return db
        .prepare(
          'SELECT reserved FROM output_index INDEXED BY output_reservations WHERE tenant=? AND account=? AND agent=? AND principal=? AND reserved>=? AND id<>? ORDER BY reserved DESC LIMIT 101',
        )
        .all(...scope, principal, since, except)
        .map((row) => String(row['reserved']));
    },
    async outputIds(principal, query) {
      check();
      ensureOutputIndex();
      let clause: string;
      const args: string[] = [];
      const index = {
        duplicate: 'output_duplicate',
        history: 'output_history',
        children: 'output_children',
        attention: 'output_attention',
        resume: 'output_resume',
      }[query.kind];
      switch (query.kind) {
        case 'children':
          clause = 'merged=? AND id>? ORDER BY id LIMIT 100';
          args.push(query.parent, query.after);
          break;
        case 'duplicate':
          clause =
            "merged IS NULL AND fingerprint=? AND status NOT IN ('cancelled','expired','failed')" +
            (query.runId ? ' AND run=?' : '') +
            ' LIMIT 1';
          args.push(query.fingerprint);
          if (query.runId) args.push(query.runId);
          break;
        case 'history':
          clause = "status='written' AND merged IS NULL AND item=? ORDER BY created DESC LIMIT 5";
          args.push(query.item);
          break;
        case 'attention':
          clause = "status='written' AND merged IS NULL AND text=1 ORDER BY created DESC LIMIT 100";
          break;
        case 'resume':
          clause = 'outstanding=1 AND id>? ORDER BY id LIMIT 100';
          args.push(query.after);
          break;
      }
      return db
        .prepare(
          'SELECT id AS value FROM output_index INDEXED BY ' +
            index +
            ' WHERE tenant=? AND account=? AND agent=? AND principal=? AND ' +
            clause,
        )
        .all(...scope, principal, ...args)
        .map((row) => String(row['value']));
    },
    async lastConversationMessageSeq(conversationId) {
      check();
      const row = db
        .prepare(
          `SELECT json_extract(value,'$.seq') AS seq FROM ${table} INDEXED BY records_chat_message_seq
         WHERE tenant=? AND account=? AND agent=? AND collection='conversation-messages'
           AND json_extract(value,'$.conversationId')=? ORDER BY json_extract(value,'$.seq') DESC LIMIT 1`,
        )
        .get(...scope, conversationId);
      return Number(row?.['seq'] ?? 0);
    },
    async *diagnosticRows<T>(
      collection: DiagnosticCollection,
      range: DiagnosticRange,
      signal?: AbortSignal,
    ) {
      check();
      signal?.throwIfAborted();
      const rows = db.prepare(
        `SELECT id,revision,value FROM ${table} AS records WHERE tenant=? AND account=? AND agent=? AND collection=? AND ${diagnosticPredicate(collection, table)}`,
      );
      for (const row of rows.iterate(...scope, collection, range.from, range.to)) {
        check();
        signal?.throwIfAborted();
        yield decode<T>(row);
      }
    },
    async activeFollowups<T>(principal: string, conversationId: string) {
      check();
      const rows = db
        .prepare(
          `SELECT id, revision, value FROM ${table} INDEXED BY records_followup_conversation
        WHERE tenant=? AND account=? AND agent=? AND collection='goal-followups'
        AND json_extract(value,'$.owner')=? AND json_extract(value,'$.conversationId')=?
        AND json_extract(value,'$.state') IN ('preparing','ready','confirming') ORDER BY id`,
        )
        .all(...scope, principal, conversationId);
      return rows.map((row) => decode<T>(row));
    },
    async followupStatus(principal, ids, pluginId, ideaId, legacy) {
      check();
      const rows = db
        .prepare(
          `SELECT r.id,json_extract(r.value,'$.state') AS state,json_extract(r.value,'$.goalId') AS goalId
        FROM json_each(?) AS wanted CROSS JOIN ${table} AS r INDEXED BY records_followup_status
        WHERE r.tenant=? AND r.account=? AND r.agent=? AND r.collection='goal-followups'
          AND r.id=wanted.value AND json_extract(r.value,'$.owner')=?
          AND ((json_extract(r.value,'$.pluginId')=? AND json_extract(r.value,'$.ideaId')=?)
            OR (? AND json_extract(r.value,'$.pluginId') IS NULL AND json_extract(r.value,'$.ideaId') IS NULL))`,
        )
        .all(JSON.stringify(ids), ...scope, principal, pluginId, ideaId, Number(legacy));
      return rows.map((row) => ({
        id: String(row['id']),
        state: String(row['state']),
        ...(typeof row['goalId'] === 'string' && { goalId: row['goalId'] }),
      }));
    },
    async conversationRows<T>(query: ConversationRowQuery) {
      check();
      return conversationRows(db, scope, query, table).map((row) => decode<T>(row));
    },
    async getConversationRuns(ids) {
      check();
      const records: StoredRecord<ConversationRun>[] = [];
      const query = db.prepare(
        `SELECT id,revision,value -> '$.run' AS value FROM ${table} WHERE tenant=? AND account=? AND agent=?
          AND collection='conversation-run-details' AND id=?`,
      );
      for (const id of ids) {
        let row;
        try {
          row = query.get(...scope, id);
        } catch (error) {
          // SQLite's JSON nesting limit is lower than JavaScript's. Older tool results
          // can legally exceed it; use the original decoder only for the affected detail.
          if (
            !(
              error instanceof Error &&
              'code' in error &&
              error.code === 'ERR_SQLITE_ERROR' &&
              error.message === 'malformed JSON'
            )
          )
            throw error;
          const detail = await transaction.get<ConversationRunDetail>(
            'conversation-run-details',
            id,
          );
          if (detail?.value.run !== undefined) records.push({ ...detail, value: detail.value.run });
          continue;
        }
        if (row && row['value'] !== null) records.push(decode<ConversationRun>(row));
      }
      return records;
    },
    async getMany<T>(collection: string, ids: readonly string[]) {
      check();
      // The JSON array keeps even very large histories below SQLite's bound-variable limit.
      const rows = db
        .prepare(
          `SELECT r.id,r.revision,r.value,wanted.key AS position FROM json_each(?) AS wanted
         CROSS JOIN ${table} AS r ON r.tenant=? AND r.account=? AND r.agent=? AND r.collection=? AND r.id=wanted.value`,
        )
        .all(JSON.stringify(ids), ...scope, collection);
      return rows
        .sort((a, b) => Number(a['position']) - Number(b['position']))
        .map((row) => decode<T>(row));
    },
    async wikiPage(query) {
      check();
      const visible = `tenant=? AND account=? AND agent=? AND collection='memory-documents'
        AND (json_extract(value,'$.type') <> 'observation' OR json_extract(value,'$.importance') IS NOT NULL)
        AND id NOT IN (SELECT value FROM json_each(?))`;
      const params = [...scope, JSON.stringify(query.superseded)];
      const counts =
        query.includeCounts === false
          ? []
          : db
              .prepare(
                `SELECT json_extract(value,'$.type') AS type, count(*) AS count
        FROM ${table} INDEXED BY records_wiki_type_date WHERE ${visible} GROUP BY json_extract(value,'$.type')`,
              )
              .all(...params)
              .map((row) => ({ type: String(row['type']), count: Number(row['count']) }));
      const ids = db
        .prepare(
          `SELECT id FROM ${table} INDEXED BY ${query.type ? 'records_wiki_type_date' : 'records_wiki_date'}
        WHERE ${visible} ${query.type ? "AND json_extract(value,'$.type')=?" : ''}
        ORDER BY json_extract(value,'$.createdAt') DESC,id LIMIT ? OFFSET ?`,
        )
        .all(...params, ...(query.type ? [query.type] : []), query.limit, query.offset)
        .map((row) => String(row['id']));
      return { ids, counts };
    },
    async listScheduleTiming(query) {
      const rows = scheduleRows(query, true);
      const items: ScheduleTiming[] = rows.slice(0, query.limit).map((row) => ({
        scheduleId: String(row['id']),
        state: String(row['state']),
        nextFireAt: row['next_fire'] === null ? null : String(row['next_fire']),
        pendingAt: row['pending_at'] === null ? null : Number(row['pending_at']),
        parked: Boolean(row['parked']),
        target: row['target'] === null ? null : JSON.parse(String(row['target'])),
      }));
      return {
        items,
        ...(rows.length > query.limit ? { nextCursor: items.at(-1)!.scheduleId } : {}),
      };
    },
    async listSchedules<T>(query: StoredScheduleQuery) {
      const rows = scheduleRows(query, false);
      const items = rows.slice(0, query.limit).map((row) => decode<T>(row));
      if (rows.length <= query.limit) return { items };
      const last = rows[query.limit - 1]!;
      const group = last['schedule_group'];
      return {
        items,
        nextCursor: group === undefined ? String(last['id']) : `${group}.${last['id']}`,
      };
    },
    async canReuse(collection, id, revision) {
      check();
      const row = db
        .prepare(
          `SELECT revision FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id=?`,
        )
        .get(...scope, collection, id);
      return row !== undefined && Number(row['revision']) === revision;
    },
    async searchEvents(query) {
      check();
      return searchEvents(db, scope, query, table);
    },
    async get<T>(collection: string, id: string) {
      check();
      const entry = load(collection, id);
      return entry ? { id, revision: entry.revision, value: JSON.parse(entry.json) as T } : null;
    },
    async getItem<T, R>(
      collection: string,
      id: string,
      selector: (value: T, key: string) => R,
      key: string,
    ) {
      check();
      const entry = load(collection, id);
      if (!entry) return null;
      let json = entry.items.get(selector)?.get(key);
      if (json === undefined) {
        json = JSON.stringify(selector(JSON.parse(entry.json) as T, key));
        if (json === undefined) throw new TypeError('getItem selector must return JSON data');
        cache.addItem(recordKey(collection, id), entry, selector, key, json);
      }
      return { id, revision: entry.revision, value: JSON.parse(json) as R };
    },
    async list<T>(collection: string, query: PageQuery) {
      check();
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200)
        throw new Error('invalid_page_size');
      const rows = db
        .prepare(
          `SELECT id, revision, value FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id>? ORDER BY id LIMIT ?`,
        )
        .all(...scope, collection, query.cursor ?? '', query.limit + 1);
      const items = rows.slice(0, query.limit).map((row) => decode<T>(row));
      const last = items.at(-1);
      return { items, ...(rows.length > query.limit && last ? { nextCursor: last.id } : {}) };
    },
    async put<T>(
      collection: string,
      input: { id: string; expectedRevision: number | null; value: T },
    ) {
      check();
      const current = db
        .prepare(
          `SELECT revision FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id=?`,
        )
        .get(...scope, collection, input.id);
      const previous = current ? Number(current['revision']) : null;
      if (previous !== input.expectedRevision)
        throw new ApplicationError('conflict', 'revision_conflict');
      const revision = (previous ?? 0) + 1;
      invalidate(collection, input.id);
      db.prepare(
        `INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tenant,account,agent,collection,id) DO UPDATE SET revision=excluded.revision, value=excluded.value`,
      ).run(...scope, collection, input.id, revision, JSON.stringify(input.value));
      return { id: input.id, revision, value: input.value };
    },
    async delete(collection, id) {
      check();
      invalidate(collection, id);
      db.prepare(
        `DELETE FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id=?`,
      ).run(...scope, collection, id);
    },
    async appendOutbox(input) {
      await transaction.put('outbox', {
        id: input.id,
        expectedRevision: null,
        value: { destination: input.destination, payload: input.payload },
      });
    },
  } satisfies StorageTransaction;
  return {
    transaction,
    close() {
      active = false;
    },
  };
}

export async function recordTransaction<T>(
  db: DatabaseSync,
  context: AccountRequestContext,
  operation: (transaction: StorageTransaction) => Promise<T>,
  agentId: string,
  cache: ReturnType<typeof createRecordCache>,
): Promise<T> {
  const transactionScope = beginTransaction(db);
  const operations = sqliteRecordOperations(db, context, agentId, cache);
  try {
    cache.checkExternalWrites(db);
    const result = await operation(operations.transaction);
    transactionScope.commit();
    return result;
  } catch (error) {
    transactionScope.rollback();
    throw error;
  } finally {
    operations.close();
  }
}
