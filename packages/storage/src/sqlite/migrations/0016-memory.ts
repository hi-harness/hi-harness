export const memoryMigration = {
  version: 16,
  name: 'local-memory-store',
  sql: `
    CREATE TABLE memory_documents (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, id TEXT NOT NULL,
      revision INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','deleted')),
      document TEXT, content_hash TEXT, context TEXT NOT NULL,
      keyword_version TEXT NOT NULL, vector_profile TEXT, graph_profile TEXT,
      vector_state TEXT NOT NULL, graph_state TEXT NOT NULL,
      vector_reason TEXT, graph_reason TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,id)
    );
    CREATE TABLE memory_operations (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, principal TEXT NOT NULL,
      operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, receipt TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,principal,operation_id)
    );
    CREATE TABLE memory_chunks (
      rowid INTEGER PRIMARY KEY,
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      memory_id TEXT NOT NULL, revision INTEGER NOT NULL, chunk_id TEXT NOT NULL,
      value TEXT NOT NULL,
      UNIQUE(tenant,account,agent,memory_id,chunk_id),
      FOREIGN KEY(tenant,account,agent,memory_id) REFERENCES memory_documents(tenant,account,agent,id)
    );
    CREATE INDEX memory_chunks_resource ON memory_chunks(tenant,account,agent,memory_id,revision);
    CREATE VIRTUAL TABLE memory_fts USING fts5(title_tokens, search_text, tokenize='unicode61');
    CREATE TABLE memory_vectors (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      memory_id TEXT NOT NULL, revision INTEGER NOT NULL, profile TEXT NOT NULL,
      chunk_id TEXT NOT NULL, segment_id TEXT NOT NULL, source_span TEXT, vector TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,memory_id,profile,chunk_id,segment_id)
    );
    CREATE INDEX memory_vectors_scope ON memory_vectors(tenant,account,agent,profile);
    CREATE TABLE memory_graph (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      memory_id TEXT NOT NULL, revision INTEGER NOT NULL, profile TEXT NOT NULL,
      fact_id TEXT NOT NULL, chunk_id TEXT NOT NULL, fact TEXT NOT NULL, vector BLOB,
      PRIMARY KEY(tenant,account,agent,memory_id,profile,fact_id)
    );
    CREATE INDEX memory_graph_scope ON memory_graph(tenant,account,agent,profile);
    CREATE TABLE memory_jobs (
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      memory_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL,
      profile TEXT NOT NULL, state TEXT NOT NULL, claim_token TEXT, context TEXT NOT NULL,
      reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(tenant,account,agent,memory_id,revision,kind,profile)
    );
    CREATE INDEX memory_jobs_queue ON memory_jobs(state,kind,profile,created_at,id);
  `,
} as const;
