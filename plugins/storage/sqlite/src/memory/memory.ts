import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  ApplicationError,
  isBackgroundPauseReason,
  type DataScope,
  type JsonValue,
  type RequestContext,
} from '@hh/contracts';
import type {
  MemoryIndexJob,
  MemoryIndexKind,
  MemoryJobResult,
  MemorySearchFilter,
  MemoryStore,
  StoredMemoryChunk,
  StoredMemoryDocument,
  StoredMemoryFact,
  StoredMemoryFactHit,
  StoredMemoryHit,
  StoredMemoryIndex,
  StoredMemoryReceipt,
  StoredMemoryVectorHit,
} from '@hh/memory/storage-ports';
import { scopeValues, transaction } from '../sqlite/index.js';
import { entityAliases, groundedPersonNames, normalizeEntityName } from '@hh/memory/storage-ports';

type Row = Record<string, unknown>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;

function index(row: Row): StoredMemoryIndex {
  const revision = Number(row['revision']);
  const active = row['status'] === 'active';
  const channel = (kind: MemoryIndexKind) => {
    const state = active ? String(row[kind + '_state']) : 'disabled';
    const profile = row[kind + '_profile'];
    const reason = active ? row[kind + '_reason'] : 'deleted';
    return {
      state: state as StoredMemoryIndex['vector']['state'],
      ...(state === 'ready' ? { indexedRevision: revision } : {}),
      ...(typeof profile === 'string' ? { indexVersion: profile } : {}),
      ...(typeof reason === 'string' ? { reason } : {}),
    };
  };
  return {
    keyword: active
      ? { state: 'ready', indexedRevision: revision, indexVersion: String(row['keyword_version']) }
      : { state: 'disabled', reason: 'deleted' },
    vector: channel('vector'),
    graph: channel('graph'),
  };
}

function document(row: Row): StoredMemoryDocument {
  return {
    memoryId: String(row['id']),
    revision: Number(row['revision']),
    status: row['status'] as 'active' | 'deleted',
    document: row['document'] === null ? null : parse<JsonValue>(row['document']),
    contentHash: row['content_hash'] === null ? null : String(row['content_hash']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    index: index(row),
  };
}

/** Filters run before ranking/candidate limits, including exact-vector candidate reads. */
function filters(filter: MemorySearchFilter): { sql: string; values: SQLInputValue[] } {
  const clauses: string[] = [];
  const values: SQLInputValue[] = [];
  if (filter.goalId === undefined) clauses.push("json_extract(d.document,'$.goalId') IS NULL");
  else {
    clauses.push(
      "(json_extract(d.document,'$.goalId') IS NULL OR json_extract(d.document,'$.goalId')=?)",
    );
    values.push(filter.goalId);
  }
  if (filter.sourceKinds?.length) {
    clauses.push(
      `json_extract(d.document,'$.source.kind') IN (${filter.sourceKinds.map(() => '?').join(',')})`,
    );
    values.push(...filter.sourceKinds);
  }
  if (filter.types?.length) {
    clauses.push(`json_extract(d.document,'$.type') IN (${filter.types.map(() => '?').join(',')})`);
    values.push(...filter.types);
  }
  for (const tag of filter.tags ?? []) {
    clauses.push(
      "EXISTS(SELECT 1 FROM json_each(json_extract(d.document,'$.tags')) WHERE value=?)",
    );
    values.push(tag);
  }
  return { sql: clauses.length ? ' AND ' + clauses.join(' AND ') : '', values };
}

function hit(row: Row): StoredMemoryHit {
  return {
    memoryId: String(row['memory_id']),
    revision: Number(row['revision']),
    document: parse<JsonValue>(row['document']),
    chunk: parse<StoredMemoryChunk>(row['chunk']),
  };
}

/** Only this store knows SQL; its host serializes calls on the shared connection. */
export function pendingSqliteMemoryJob(
  db: DatabaseSync,
  kind: MemoryIndexKind,
  profile: string,
  graphDefaultEnabled: boolean,
  excludedAccounts: readonly { tenantId: string; accountId: string }[],
) {
  const graphFilter =
    kind === 'graph'
      ? ` AND COALESCE((SELECT s.enabled FROM memory_graph_settings s
           WHERE s.tenant=j.tenant AND s.account=j.account AND s.agent=j.agent),?)=1`
      : '';
  return db
    .prepare(
      `SELECT j.* FROM memory_jobs j JOIN memory_documents d ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent AND d.id=j.memory_id WHERE j.state='pending' AND j.kind=? AND j.profile=? AND d.status='active' AND d.revision=j.revision AND d.${kind}_profile=j.profile${graphFilter} AND NOT EXISTS (SELECT 1 FROM json_each(?) excluded WHERE json_extract(excluded.value,'$.tenantId')=j.tenant AND json_extract(excluded.value,'$.accountId')=j.account) ORDER BY j.created_at,j.id LIMIT 1`,
    )
    .get(
      kind,
      profile,
      ...(kind === 'graph' ? [Number(graphDefaultEnabled)] : []),
      JSON.stringify(excludedAccounts),
    );
}

export function createMemoryStore(db: DatabaseSync) {
  function getRow(scope: DataScope, id: string) {
    return db
      .prepare('SELECT * FROM memory_documents WHERE tenant=? AND account=? AND agent=? AND id=?')
      .get(...scopeValues(scope), id);
  }
  function getChunks(scope: DataScope, id: string): StoredMemoryChunk[] {
    return db
      .prepare(
        'SELECT value FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=? ORDER BY rowid',
      )
      .all(...scopeValues(scope), id)
      .map((row) => parse<StoredMemoryChunk>(row['value']));
  }
  function operation(context: RequestContext, operationId: string, hash: string) {
    const prior = db
      .prepare(
        'SELECT request_hash,receipt FROM memory_operations WHERE tenant=? AND account=? AND agent=? AND principal=? AND operation_id=?',
      )
      .get(...scopeValues(context.scope), context.principalId, operationId);
    if (!prior) return null;
    if (prior['request_hash'] !== hash)
      throw new ApplicationError('conflict', 'operation_conflict');
    return parse<StoredMemoryReceipt>(prior['receipt']);
  }
  function recordOperation(
    context: RequestContext,
    operationId: string,
    hash: string,
    receipt: StoredMemoryReceipt,
  ) {
    db.prepare('INSERT INTO memory_operations VALUES (?,?,?,?,?,?,?)').run(
      ...scopeValues(context.scope),
      context.principalId,
      operationId,
      hash,
      JSON.stringify(receipt),
    );
  }
  function clearIndexes(scope: DataScope, id: string) {
    const values = [...scopeValues(scope), id];
    db.prepare(
      'DELETE FROM memory_fts WHERE rowid IN (SELECT rowid FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=?)',
    ).run(...values);
    db.prepare(
      'DELETE FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=?',
    ).run(...values);
    db.prepare(
      'DELETE FROM memory_vectors WHERE tenant=? AND account=? AND agent=? AND memory_id=?',
    ).run(...values);
    db.prepare(
      'DELETE FROM memory_graph WHERE tenant=? AND account=? AND agent=? AND memory_id=?',
    ).run(...values);
    db.prepare(
      "UPDATE memory_jobs SET state='superseded',claim_token=NULL WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND state IN ('pending','processing')",
    ).run(...values);
  }
  function enqueue(
    context: RequestContext,
    id: string,
    revision: number,
    kind: MemoryIndexKind,
    profile: string,
    now: string,
  ) {
    db.prepare(
      "INSERT INTO memory_jobs(id,tenant,account,agent,memory_id,revision,kind,profile,state,context,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?) ON CONFLICT(tenant,account,agent,memory_id,revision,kind,profile) DO UPDATE SET state='pending',claim_token=NULL,reason=NULL,updated_at=excluded.updated_at",
    ).run(
      randomUUID(),
      ...scopeValues(context.scope),
      id,
      revision,
      kind,
      profile,
      JSON.stringify(context),
      now,
      now,
    );
  }
  function validJob(job: MemoryIndexJob): Row | null {
    const row = db
      .prepare(
        "SELECT j.id, j.reason FROM memory_jobs j JOIN memory_documents d ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent AND d.id=j.memory_id WHERE j.id=? AND j.tenant=? AND j.account=? AND j.agent=? AND j.memory_id=? AND j.revision=? AND j.kind=? AND j.profile=? AND j.state='processing' AND j.claim_token=? AND d.status='active' AND d.revision=j.revision AND d." +
          job.kind +
          '_profile=j.profile',
      )
      .get(
        job.jobId,
        ...scopeValues(job.context.scope),
        job.memoryId,
        job.revision,
        job.kind,
        job.profile,
        job.claimToken,
      );
    return row ?? null;
  }
  function claimRow(row: Row, kind: MemoryIndexKind, profile: string): MemoryIndexJob | null {
    const claimToken = randomUUID();
    const context = parse<RequestContext>(row['context']);
    const jobId = String(row['id']);
    const memoryId = String(row['memory_id']);
    const updated = db
      .prepare(
        "UPDATE memory_jobs SET state='processing',claim_token=?,updated_at=? WHERE id=? AND state='pending'",
      )
      .run(claimToken, new Date().toISOString(), jobId);
    if (updated.changes === 0) return null;
    db.prepare(
      `UPDATE memory_documents SET ${kind}_state='processing' WHERE tenant=? AND account=? AND agent=? AND id=?`,
    ).run(...scopeValues(context.scope), memoryId);
    const source = getRow(context.scope, memoryId)!;
    const reason = row['reason'];
    return {
      jobId,
      kind,
      ...(isBackgroundPauseReason(reason) ? { backgroundPauseReason: reason } : {}),
      profile,
      claimToken,
      context,
      memoryId,
      revision: Number(row['revision']),
      document: parse<JsonValue>(source['document']),
      chunks: getChunks(context.scope, memoryId),
    };
  }
  function graphEnabled(scope: DataScope, defaultEnabled: boolean): boolean {
    const row = db
      .prepare('SELECT enabled FROM memory_graph_settings WHERE tenant=? AND account=? AND agent=?')
      .get(...scopeValues(scope));
    return row ? row['enabled'] === 1 : defaultEnabled;
  }

  const api = {
    async graphEnabled(scope, defaultEnabled) {
      return graphEnabled(scope, defaultEnabled);
    },
    async setGraphEnabled(scope, enabled) {
      db.prepare(
        `INSERT INTO memory_graph_settings (tenant,account,agent,enabled) VALUES (?,?,?,?)
         ON CONFLICT(tenant,account,agent) DO UPDATE SET enabled=excluded.enabled`,
      ).run(...scopeValues(scope), Number(enabled));
    },
    async upsert(context, input) {
      const scope = scopeValues(context.scope);
      const hash = 'upsert:' + input.memoryId + ':' + input.requestHash;
      return transaction(db, () => {
        const prior = operation(context, input.operationId, hash);
        if (prior) return prior;
        const current = getRow(context.scope, input.memoryId);
        if ((current ? Number(current['revision']) : null) !== input.expectedRevision)
          throw new ApplicationError('conflict', 'revision_conflict');
        const now = new Date().toISOString();
        const revision = Number(current?.['revision'] ?? 0) + 1;
        const enabled = graphEnabled(context.scope, input.graphDefaultEnabled ?? true);
        const graphProfile = enabled && !input.graphNotRequested ? input.graphProfile : null;
        const graphReason = input.graphNotRequested
          ? 'not_requested'
          : enabled
            ? null
            : 'configured_off';
        clearIndexes(context.scope, input.memoryId);
        db.prepare(
          `INSERT INTO memory_documents(tenant,account,agent,id,revision,status,document,content_hash,context,keyword_version,vector_profile,graph_profile,vector_state,graph_state,graph_reason,created_at,updated_at)
          VALUES(?,?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(tenant,account,agent,id) DO UPDATE SET revision=excluded.revision,status='active',document=excluded.document,content_hash=excluded.content_hash,context=excluded.context,keyword_version=excluded.keyword_version,vector_profile=excluded.vector_profile,graph_profile=excluded.graph_profile,vector_state=excluded.vector_state,graph_state=excluded.graph_state,vector_reason=NULL,graph_reason=excluded.graph_reason,updated_at=excluded.updated_at`,
        ).run(
          ...scope,
          input.memoryId,
          revision,
          JSON.stringify(input.document),
          input.contentHash,
          JSON.stringify(context),
          input.keywordVersion,
          input.vectorProfile,
          graphProfile,
          input.vectorProfile ? 'pending' : 'disabled',
          graphProfile ? 'pending' : 'disabled',
          graphReason,
          current ? String(current['created_at']) : now,
          now,
        );
        for (const chunk of input.chunks) {
          const inserted = db
            .prepare(
              'INSERT INTO memory_chunks(tenant,account,agent,memory_id,revision,chunk_id,value) VALUES(?,?,?,?,?,?,?)',
            )
            .run(...scope, input.memoryId, revision, chunk.chunkId, JSON.stringify(chunk));
          db.prepare('INSERT INTO memory_fts(rowid,title_tokens,search_text) VALUES(?,?,?)').run(
            inserted.lastInsertRowid,
            chunk.searchTitle ?? '',
            chunk.searchText,
          );
        }
        if (input.vectorProfile)
          enqueue(context, input.memoryId, revision, 'vector', input.vectorProfile, now);
        if (graphProfile) enqueue(context, input.memoryId, revision, 'graph', graphProfile, now);
        const stored = getRow(context.scope, input.memoryId)!;
        const receipt: StoredMemoryReceipt = {
          memoryId: input.memoryId,
          operationId: input.operationId,
          revision,
          status: 'accepted',
          index: index(stored),
        };
        recordOperation(context, input.operationId, hash, receipt);
        return receipt;
      });
    },
    async remove(context, input) {
      const hash = 'delete:' + input.memoryId + ':' + input.requestHash;
      return transaction(db, () => {
        const prior = operation(context, input.operationId, hash);
        if (prior) return prior;
        const current = getRow(context.scope, input.memoryId);
        if (!current) throw new ApplicationError('not_found', 'memory_not_found');
        if (Number(current['revision']) !== input.expectedRevision)
          throw new ApplicationError('conflict', 'revision_conflict');
        const revision = Number(current['revision']) + (current['status'] === 'deleted' ? 0 : 1);
        clearIndexes(context.scope, input.memoryId);
        db.prepare(
          "UPDATE memory_documents SET revision=?,status='deleted',document=NULL,content_hash=NULL,vector_profile=NULL,graph_profile=NULL,vector_state='disabled',graph_state='disabled',vector_reason='deleted',graph_reason='deleted',updated_at=? WHERE tenant=? AND account=? AND agent=? AND id=?",
        ).run(revision, new Date().toISOString(), ...scopeValues(context.scope), input.memoryId);
        const receipt: StoredMemoryReceipt = {
          memoryId: input.memoryId,
          operationId: input.operationId,
          revision,
          status: 'deleted',
        };
        recordOperation(context, input.operationId, hash, receipt);
        return receipt;
      });
    },
    async listDocuments(scope, filter, query, limit, cursor) {
      const selection = filters(filter);
      return db
        .prepare(
          `SELECT d.* FROM memory_documents d
        WHERE d.tenant=? AND d.account=? AND d.agent=? AND d.status='active'${selection.sql}
          AND d.id>? AND (?='' OR instr(lower(json_extract(d.document,'$.content')),lower(?))>0
          OR instr(lower(COALESCE(json_extract(d.document,'$.title'),'')),lower(?))>0)
        ORDER BY d.id LIMIT ?`,
        )
        .all(...scopeValues(scope), ...selection.values, cursor ?? '', query, query, query, limit)
        .map(document);
    },
    async browseGraph(scope, profile, filter, query, limit) {
      const selection = filters(filter);
      const normalized = normalizeEntityName(query);
      const read = (match: string, relevance = '') =>
        db
          .prepare(
            `WITH search(text, name) AS (VALUES (lower(?), ?))
        SELECT g.memory_id,g.revision,g.fact,c.value AS chunk,d.document
        FROM memory_graph g JOIN memory_documents d ON d.tenant=g.tenant AND d.account=g.account AND d.agent=g.agent AND d.id=g.memory_id
        JOIN memory_chunks c ON c.tenant=g.tenant AND c.account=g.account AND c.agent=g.agent AND c.memory_id=g.memory_id AND c.chunk_id=g.chunk_id
        CROSS JOIN search
        WHERE g.tenant=? AND g.account=? AND g.agent=? AND g.profile=? AND d.status='active'
          AND d.revision=g.revision AND c.revision=g.revision AND d.graph_profile=g.profile AND d.graph_state='ready'${selection.sql}
          ${match}
        ORDER BY ${relevance}d.updated_at DESC,g.memory_id,g.fact_id LIMIT ?`,
          )
          .all(query, normalized, ...scopeValues(scope), profile, ...selection.values, limit)
          .map((row) => ({ ...hit(row), fact: parse<StoredMemoryFact>(row['fact']) }));
      if (!query) return read('');
      const entityMatch = `
        instr(lower(json_extract(g.fact,'$.subject.name')),search.text)>0
        OR instr(lower(json_extract(g.fact,'$.object.name')),search.text)>0`;
      const direct = read(
        `AND (${entityMatch} OR instr(lower(json_extract(g.fact,'$.statement')),search.text)>0
          OR instr(lower(json_extract(g.fact,'$.value')),search.text)>0)`,
        `CASE WHEN ${entityMatch} THEN 0 ELSE 1 END,`,
      );
      if (
        direct.length < limit &&
        /^\p{Script=Han}{2,6}(?:\(\p{Script=Han}{2,4}\))?$/u.test(normalized)
      ) {
        const aliases = read(`AND (json_extract(g.fact,'$.subject.subtype')='person'
          OR json_extract(g.fact,'$.object.subtype')='person') AND EXISTS (
          SELECT 1 FROM json_each(g.fact,'$.quotes') quote
          WHERE instr(replace(replace(replace(json_extract(quote.value,'$.text'),'（','('),'）',')'),' ',''),search.name)>0
        )`);
        const matched = new Map(direct.map((row) => [row.fact.factId, row]));
        for (const row of aliases) {
          const { subject, object, quotes, factId } = row.fact;
          if (
            [subject, object].some(
              (ref) =>
                ref?.type === 'ACTOR' &&
                ref.subtype === 'person' &&
                [...groundedPersonNames(ref.name, quotes)].some((name) =>
                  entityAliases(name).includes(normalized),
                ),
            )
          )
            matched.set(factId, row);
        }
        if (matched.size) return [...matched.values()].slice(0, limit);
      }
      if (direct.length) return direct;
      return read(`AND (instr(lower(json_extract(d.document,'$.title')),search.text)>0
        OR instr(lower(json_extract(d.document,'$.source.id')),search.text)>0
        OR instr(lower(json_extract(d.document,'$.source.uri')),search.text)>0
        OR instr(lower(json_extract(c.value,'$.content')),search.text)>0)`);
    },
    async get(scope, id) {
      const row = getRow(scope, id);
      return row ? document(row) : null;
    },
    async chunks(scope, id) {
      return getChunks(scope, id);
    },
    async keywordSearch(scope, terms, filter, limit) {
      if (!terms.length) return [];
      const query = [...new Set(terms)]
        .map((term) => '"' + term.replaceAll('"', '""') + '"')
        .join(' OR ');
      const selection = filters(filter);
      return db
        .prepare(
          // Start with MATCH, then resolve each hit by rowid. Starting with scoped chunks makes
          // SQLite revisit the FTS index for each chunk, which is costly for long queries.
          `SELECT c.memory_id,c.revision,c.value AS chunk,d.document
        FROM memory_fts CROSS JOIN memory_chunks c ON c.rowid=memory_fts.rowid
        JOIN memory_documents d ON d.tenant=c.tenant AND d.account=c.account AND d.agent=c.agent AND d.id=c.memory_id
        WHERE memory_fts MATCH ? AND c.tenant=? AND c.account=? AND c.agent=? AND d.status='active' AND d.revision=c.revision${selection.sql}
        ORDER BY bm25(memory_fts,5.0,1.0),c.memory_id,c.rowid LIMIT ?`,
        )
        .all(query, ...scopeValues(scope), ...selection.values, limit)
        .map(hit);
    },
    async vectorCandidates(scope, profile, filter, limit) {
      const selection = filters(filter);
      const rows = db
        .prepare(
          `SELECT v.memory_id,v.revision,v.segment_id,v.source_span,v.vector,c.value AS chunk,d.document
        FROM memory_vectors v JOIN memory_documents d ON d.tenant=v.tenant AND d.account=v.account AND d.agent=v.agent AND d.id=v.memory_id
        JOIN memory_chunks c ON c.tenant=v.tenant AND c.account=v.account AND c.agent=v.agent AND c.memory_id=v.memory_id AND c.chunk_id=v.chunk_id
        WHERE v.tenant=? AND v.account=? AND v.agent=? AND v.profile=? AND d.status='active' AND d.revision=v.revision AND c.revision=v.revision AND d.vector_profile=v.profile AND d.vector_state='ready'${selection.sql} ORDER BY v.memory_id,v.chunk_id,v.segment_id LIMIT ?`,
        )
        .all(...scopeValues(scope), profile, ...selection.values, limit + 1);
      if (rows.length > limit)
        throw new ApplicationError('unavailable', 'vector_capacity_exceeded');
      return rows.map(
        (row) =>
          ({
            ...hit(row),
            segmentId: String(row['segment_id']),
            vector: parse<readonly number[]>(row['vector']),
            ...(row['source_span'] === null
              ? {}
              : { sourceSpan: parse<{ start: number; end: number }>(row['source_span']) }),
          }) satisfies StoredMemoryVectorHit,
      );
    },
    async graphCandidates(scope, profile, filter, limit) {
      const selection = filters(filter);
      const from = `FROM memory_graph g JOIN memory_documents d ON d.tenant=g.tenant AND d.account=g.account AND d.agent=g.agent AND d.id=g.memory_id
        JOIN memory_chunks c ON c.tenant=g.tenant AND c.account=g.account AND c.agent=g.agent AND c.memory_id=g.memory_id AND c.chunk_id=g.chunk_id
        WHERE g.tenant=? AND g.account=? AND g.agent=? AND g.profile=? AND d.status='active' AND d.revision=g.revision AND c.revision=g.revision AND d.graph_profile=g.profile AND d.graph_state='ready'${selection.sql}`;
      const values = [...scopeValues(scope), profile, ...selection.values];
      const rows = db
        .prepare(
          `SELECT g.memory_id,g.revision,g.chunk_id,g.fact,g.vector ${from} ORDER BY g.memory_id,g.fact_id LIMIT ?`,
        )
        .all(...values, limit + 1);
      if (rows.length > limit) throw new ApplicationError('unavailable', 'graph_capacity_exceeded');
      // Many facts share one source: read and parse each document and chunk once, not per fact.
      const documents = new Map<string, JsonValue>();
      for (const row of db.prepare(`SELECT DISTINCT d.id,d.document ${from}`).all(...values))
        documents.set(String(row['id']), parse<JsonValue>(row['document']));
      const chunks = new Map<string, StoredMemoryChunk>();
      for (const row of db
        .prepare(`SELECT DISTINCT c.memory_id,c.chunk_id,c.value ${from}`)
        .all(...values))
        chunks.set(
          String(row['memory_id']) + '\u0000' + String(row['chunk_id']),
          parse<StoredMemoryChunk>(row['value']),
        );
      return rows.map((row) => {
        const fact = parse<StoredMemoryFact>(row['fact']);
        const blob = row['vector'];
        const memoryId = String(row['memory_id']);
        return {
          memoryId,
          revision: Number(row['revision']),
          document: documents.get(memoryId)!,
          chunk: chunks.get(memoryId + '\u0000' + String(row['chunk_id']))!,
          fact:
            blob instanceof Uint8Array
              ? {
                  ...fact,
                  vector: Array.from(
                    new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4),
                  ),
                }
              : fact,
        } satisfies StoredMemoryFactHit;
      });
    },
    async memoryLinks(scope, profile) {
      const values = [...scopeValues(scope), profile];
      return {
        entities: db
          .prepare(
            'SELECT left_key,right_key,verdict FROM memory_entity_links WHERE tenant=? AND account=? AND agent=? AND profile=? ORDER BY left_key,right_key',
          )
          .all(...values)
          .map((row) => ({
            leftKey: String(row['left_key']),
            rightKey: String(row['right_key']),
            verdict: row['verdict'] as 'same' | 'different',
          })),
        facts: db
          .prepare(
            'SELECT effect_fact,cause_fact,verdict FROM memory_fact_links WHERE tenant=? AND account=? AND agent=? AND profile=? ORDER BY effect_fact,cause_fact',
          )
          .all(...values)
          .map((row) => ({
            effectFact: String(row['effect_fact']),
            causeFact: String(row['cause_fact']),
            verdict: row['verdict'] as 'causal' | 'not_causal',
          })),
      };
    },
    async recordMemoryLinks(scope, profile, links) {
      if (links.entities.some((link) => !(link.leftKey < link.rightKey)))
        throw new ApplicationError('invalid_request', 'invalid_memory_link');
      const now = new Date().toISOString();
      transaction(db, () => {
        for (const link of links.entities)
          db.prepare(
            'INSERT INTO memory_entity_links VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant,account,agent,profile,left_key,right_key) DO UPDATE SET verdict=excluded.verdict,decided_at=excluded.decided_at',
          ).run(...scopeValues(scope), profile, link.leftKey, link.rightKey, link.verdict, now);
        for (const link of links.facts)
          db.prepare(
            'INSERT INTO memory_fact_links VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant,account,agent,profile,effect_fact,cause_fact) DO UPDATE SET verdict=excluded.verdict,decided_at=excluded.decided_at',
          ).run(...scopeValues(scope), profile, link.effectFact, link.causeFact, link.verdict, now);
      });
    },
    async timeCandidates(scope, window, filter, limit) {
      const selection = filters(filter);
      const timestamp =
        "coalesce(json_extract(d.document,'$.source.factOccurredAt'),json_extract(d.document,'$.source.occurredAt'))";
      return db
        .prepare(
          `SELECT c.memory_id,c.revision,c.value AS chunk,d.document
        FROM memory_chunks c JOIN memory_documents d ON d.tenant=c.tenant AND d.account=c.account AND d.agent=c.agent AND d.id=c.memory_id
        WHERE c.tenant=? AND c.account=? AND c.agent=? AND d.status='active' AND d.revision=c.revision
          AND substr(${timestamp},1,10)>=? AND substr(${timestamp},1,10)<?${selection.sql}
        ORDER BY ${timestamp} DESC,c.memory_id,c.rowid LIMIT ?`,
        )
        .all(...scopeValues(scope), window.from, window.to, ...selection.values, limit)
        .map(hit);
    },
    async configureProfiles(profiles) {
      transaction(db, () => {
        for (const row of db
          .prepare("SELECT * FROM memory_documents WHERE status='active'")
          .all()) {
          const context = parse<RequestContext>(row['context']);
          for (const kind of ['vector', 'graph'] as const) {
            const profile = profiles[kind];
            if (row[kind + '_profile'] === profile || (kind === 'vector' && !profile)) continue;
            if (
              kind === 'graph' &&
              (row['graph_reason'] === 'not_requested' || row['graph_reason'] === 'configured_off')
            )
              continue;
            db.prepare(
              `UPDATE memory_jobs SET state='superseded',claim_token=NULL WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND kind=? AND state IN ('pending','processing')`,
            ).run(...scopeValues(context.scope), String(row['id']), kind);
            const key = [...scopeValues(context.scope), String(row['id'])] as const;
            const revision = Number(row['revision']);
            const ready =
              kind === 'vector' &&
              db
                .prepare(
                  "SELECT 1 FROM memory_jobs WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND revision=? AND kind='vector' AND profile=? AND state='ready' AND (EXISTS(SELECT 1 FROM memory_vectors WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND revision=? AND profile=?) OR NOT EXISTS(SELECT 1 FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND revision=?))",
                )
                .get(...key, revision, profile, ...key, revision, profile, ...key, revision);
            if (kind === 'graph')
              db.prepare(
                'DELETE FROM memory_graph WHERE tenant=? AND account=? AND agent=? AND memory_id=?',
              ).run(...key);
            db.prepare(
              `UPDATE memory_documents SET ${kind}_profile=?,${kind}_state=?,${kind}_reason=NULL WHERE tenant=? AND account=? AND agent=? AND id=?`,
            ).run(profile, ready ? 'ready' : profile ? 'pending' : 'disabled', ...key);
            if (profile && !ready)
              enqueue(
                context,
                String(row['id']),
                Number(row['revision']),
                kind,
                profile,
                new Date().toISOString(),
              );
          }
        }
      });
    },
    async recoverJobs() {
      transaction(db, () => {
        db.prepare(
          "UPDATE memory_jobs SET state='pending',claim_token=NULL WHERE state='processing'",
        ).run();
        db.prepare(
          "UPDATE memory_documents SET vector_state='pending' WHERE status='active' AND vector_state='processing'",
        ).run();
        db.prepare(
          "UPDATE memory_documents SET graph_state='pending' WHERE status='active' AND graph_state='processing'",
        ).run();
      });
    },
    async claimJob(kind, profile, graphDefaultEnabled = true, excludedAccounts = []) {
      return transaction(db, () => {
        const row = pendingSqliteMemoryJob(
          db,
          kind,
          profile,
          graphDefaultEnabled,
          excludedAccounts,
        );
        return row ? claimRow(row, kind, profile) : null;
      });
    },
    async claimGraphBatch(anchor, limit, maxContentBytes, graphDefaultEnabled = true) {
      if (
        anchor.kind !== 'graph' ||
        limit < 1 ||
        anchor.chunks.length !== 1 ||
        Buffer.byteLength(anchor.chunks[0]!.content, 'utf8') > maxContentBytes
      )
        return [];
      return transaction(db, () => {
        const { context, profile } = anchor;
        if (!validJob(anchor) || !graphEnabled(context.scope, graphDefaultEnabled)) return [];
        const rows = db
          .prepare(
            `SELECT j.* FROM memory_jobs j
             JOIN memory_documents d ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent
               AND d.id=j.memory_id AND d.revision=j.revision
             JOIN memory_chunks c ON c.tenant=j.tenant AND c.account=j.account AND c.agent=j.agent
               AND c.memory_id=j.memory_id AND c.revision=j.revision
             WHERE j.tenant=? AND j.account=? AND j.agent=? AND j.profile=? AND j.kind='graph'
               AND j.state='pending' AND d.status='active' AND d.graph_profile=j.profile
               AND json_extract(j.context,'$.principalId')=?
               AND json_extract(j.context,'$.delegationRef') IS ?
               AND json_extract(d.document,'$.goalId') IS json_extract(?,'$.goalId')
               AND (SELECT COUNT(*) FROM memory_chunks other WHERE other.tenant=c.tenant
                 AND other.account=c.account AND other.agent=c.agent AND other.memory_id=c.memory_id
                 AND other.revision=c.revision)=1
               AND length(CAST(json_extract(c.value,'$.content') AS BLOB))<=?
             ORDER BY j.created_at,j.id LIMIT ?`,
          )
          .all(
            ...scopeValues(context.scope),
            profile,
            context.principalId,
            context.delegationRef ?? null,
            JSON.stringify(anchor.document),
            maxContentBytes,
            limit,
          );
        return rows
          .map((row) => claimRow(row, 'graph', profile))
          .filter((job): job is MemoryIndexJob => job !== null);
      });
    },
    async completeJob(job, result: MemoryJobResult) {
      return transaction(db, () => {
        if (!validJob(job)) return false;
        const chunkIds = new Set(
          getChunks(job.context.scope, job.memoryId).map((chunk) => chunk.chunkId),
        );
        const scope = scopeValues(job.context.scope);
        if (job.kind === 'vector') {
          if (!result.vectors || (chunkIds.size > 0 && result.vectors.length === 0))
            throw new ApplicationError('invalid_request', 'invalid_memory_vectors');
          db.prepare(
            'DELETE FROM memory_vectors WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND profile=?',
          ).run(...scope, job.memoryId, job.profile);
          for (const [i, item] of result.vectors.entries()) {
            if (
              !chunkIds.has(item.chunkId) ||
              !item.vector.length ||
              !item.vector.every(Number.isFinite)
            )
              throw new ApplicationError('invalid_request', 'invalid_memory_vectors');
            db.prepare('INSERT INTO memory_vectors VALUES(?,?,?,?,?,?,?,?,?,?)').run(
              ...scope,
              job.memoryId,
              job.revision,
              job.profile,
              item.chunkId,
              item.segmentId ?? String(i),
              item.sourceSpan ? JSON.stringify(item.sourceSpan) : null,
              JSON.stringify(item.vector),
            );
          }
        } else {
          if (!result.graph) throw new ApplicationError('invalid_request', 'invalid_memory_graph');
          const factIds = new Set(result.graph.map((fact) => fact.factId));
          if (
            factIds.size !== result.graph.length ||
            result.graph.some(
              (fact) =>
                !chunkIds.has(fact.chunkId) ||
                fact.causes.some((cause) => cause === fact.factId || !factIds.has(cause)) ||
                (fact.vector !== undefined &&
                  (!fact.vector.length || !fact.vector.every(Number.isFinite))),
            )
          )
            throw new ApplicationError('invalid_request', 'invalid_memory_graph');
          db.prepare(
            'DELETE FROM memory_graph WHERE tenant=? AND account=? AND agent=? AND memory_id=?',
          ).run(...scope, job.memoryId);
          for (const { vector, ...fact } of result.graph)
            db.prepare('INSERT INTO memory_graph VALUES(?,?,?,?,?,?,?,?,?,?)').run(
              ...scope,
              job.memoryId,
              job.revision,
              job.profile,
              fact.factId,
              fact.chunkId,
              JSON.stringify(fact),
              vector ? new Uint8Array(new Float32Array(vector).buffer) : null,
            );
        }
        db.prepare(
          "UPDATE memory_jobs SET state='ready',claim_token=NULL,updated_at=? WHERE id=?",
        ).run(new Date().toISOString(), job.jobId);
        db.prepare(
          `UPDATE memory_documents SET ${job.kind}_state='ready',${job.kind}_reason=NULL WHERE tenant=? AND account=? AND agent=? AND id=?`,
        ).run(...scope, job.memoryId);
        return true;
      });
    },
    async deferJob(job, reason) {
      return transaction(db, () => {
        if (!validJob(job)) return false;
        db.prepare(
          "UPDATE memory_jobs SET state='pending',claim_token=NULL,reason=?,updated_at=? WHERE id=?",
        ).run(reason, new Date().toISOString(), job.jobId);
        db.prepare(
          `UPDATE memory_documents SET ${job.kind}_state='pending',${job.kind}_reason=? WHERE tenant=? AND account=? AND agent=? AND id=?`,
        ).run(reason, ...scopeValues(job.context.scope), job.memoryId);
        return true;
      });
    },
    async clearBackgroundPause(job) {
      return transaction(db, () => {
        if (!job.backgroundPauseReason || validJob(job)?.['reason'] !== job.backgroundPauseReason)
          return false;
        db.prepare('UPDATE memory_jobs SET reason=NULL WHERE id=?').run(job.jobId);
        db.prepare(
          `UPDATE memory_documents SET ${job.kind}_reason=NULL WHERE tenant=? AND account=? AND agent=? AND id=?`,
        ).run(...scopeValues(job.context.scope), job.memoryId);
        return true;
      });
    },
    async failJob(job, reason, outcome = 'failed') {
      return transaction(db, () => {
        if (!validJob(job)) return false;
        db.prepare(
          'UPDATE memory_jobs SET state=?,claim_token=NULL,reason=?,updated_at=? WHERE id=?',
        ).run(outcome, reason, new Date().toISOString(), job.jobId);
        db.prepare(
          `UPDATE memory_documents SET ${job.kind}_state=?,${job.kind}_reason=? WHERE tenant=? AND account=? AND agent=? AND id=?`,
        ).run(
          outcome === 'skipped' ? 'disabled' : 'failed',
          reason,
          ...scopeValues(job.context.scope),
          job.memoryId,
        );
        return true;
      });
    },
    async graphReadyCount(scope, profile) {
      const row = db
        .prepare(
          "SELECT COUNT(*) AS count FROM memory_documents WHERE tenant=? AND account=? AND agent=? AND status='active' AND graph_profile=? AND graph_state='ready'",
        )
        .get(...scopeValues(scope), profile);
      return Number(row?.['count']);
    },
    async graphFailures(scope, profile) {
      const rows = db
        .prepare(
          `SELECT j.state AS outcome,coalesce(j.reason,'graph_index_failed') AS reason,COUNT(*) AS count,
            MAX(j.updated_at) AS last_failed_at
         FROM memory_jobs j JOIN memory_documents d
           ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent AND d.id=j.memory_id
         WHERE j.tenant=? AND j.account=? AND j.agent=? AND j.kind='graph' AND j.profile=?
           AND j.state IN ('failed','skipped') AND d.status='active' AND d.revision=j.revision AND d.graph_profile=j.profile
         GROUP BY outcome,coalesce(j.reason,'graph_index_failed') ORDER BY outcome DESC,count DESC,last_failed_at DESC,reason
         LIMIT 10`,
        )
        .all(...scopeValues(scope), profile);
      return rows.map((row) => ({
        reason: String(row['reason']),
        count: Number(row['count']),
        lastFailedAt: String(row['last_failed_at']),
        outcome: row['outcome'] === 'skipped' ? ('skipped' as const) : ('failed' as const),
      }));
    },
    async retryFailedGraph(scope, profile, graphDefaultEnabled = true) {
      return transaction(db, () => {
        if (!graphEnabled(scope, graphDefaultEnabled)) return 0;
        const values = [...scopeValues(scope), profile];
        const queued = db
          .prepare(
            `UPDATE memory_jobs SET state='pending',reason=NULL,updated_at=?
           WHERE tenant=? AND account=? AND agent=? AND profile=? AND kind='graph' AND state IN ('failed','skipped')
             AND (memory_id,revision) IN (SELECT id,revision FROM memory_documents
               WHERE tenant=? AND account=? AND agent=? AND graph_profile=? AND status='active')
           RETURNING memory_id,revision`,
          )
          .all(new Date().toISOString(), ...values, ...values);
        const reset = db.prepare(
          `UPDATE memory_documents SET graph_state='pending',graph_reason=NULL
           WHERE tenant=? AND account=? AND agent=? AND graph_profile=? AND id=? AND revision=?`,
        );
        for (const item of queued)
          reset.run(...values, String(item['memory_id']), Number(item['revision']));
        return queued.length;
      });
    },
    async jobCounts(scope, kind, profile) {
      const clauses = (kind ? ' AND j.kind=?' : '') + (profile ? ' AND j.profile=?' : '');
      const values = [
        ...scopeValues(scope),
        ...(kind ? [kind] : []),
        ...(profile ? [profile] : []),
      ];
      const rows = db
        .prepare(
          "SELECT j.state,COUNT(*) AS count FROM memory_jobs j JOIN memory_documents d ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent AND d.id=j.memory_id WHERE j.tenant=? AND j.account=? AND j.agent=? AND j.state IN ('pending','processing','failed') AND d.status='active' AND d.revision=j.revision AND ((j.kind='vector' AND d.vector_profile=j.profile) OR (j.kind='graph' AND d.graph_profile=j.profile))" +
            clauses +
            ' GROUP BY j.state',
        )
        .all(...values);
      const result = { pending: 0, processing: 0, failed: 0 };
      for (const row of rows) result[row['state'] as keyof typeof result] = Number(row['count']);
      return result;
    },
  } satisfies MemoryStore;
  return api;
}
