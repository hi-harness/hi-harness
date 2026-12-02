export const recentJsonlMigration = {
  version: 20,
  name: 'recent-jsonl',
  sql: `
    CREATE TABLE memory_recent_jsonl_imports (
      id TEXT PRIMARY KEY NOT NULL,
      tenant TEXT NOT NULL,
      account TEXT NOT NULL,
      agent TEXT NOT NULL,
      import_key_hash TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
      format TEXT CHECK (format IN ('codex', 'hh-transcript', 'hh-diagnostics')),
      last_start_line INTEGER,
      next_line INTEGER,
      last_hash TEXT,
      last_added_chunks INTEGER,
      last_skipped_records INTEGER,
      UNIQUE (tenant, account, agent, import_key_hash)
    ) STRICT;

    CREATE TABLE memory_recent_jsonl_chunks (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      import_id TEXT NOT NULL REFERENCES memory_recent_jsonl_imports(id),
      tenant TEXT NOT NULL,
      account TEXT NOT NULL,
      agent TEXT NOT NULL,
      line INTEGER NOT NULL,
      part INTEGER NOT NULL,
      body TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      occurred_at TEXT,
      indexed_at INTEGER NOT NULL,
      UNIQUE (import_id, line, part)
    ) STRICT;
    CREATE INDEX memory_recent_jsonl_scope_time
      ON memory_recent_jsonl_chunks (tenant, account, agent, indexed_at DESC, row_id DESC);
    CREATE INDEX memory_recent_messages_all_scope_time
      ON memory_recent_messages (tenant, account, agent, sent_at DESC, id DESC)
      WHERE state = 'active';

    CREATE VIRTUAL TABLE memory_recent_jsonl_fts USING fts5(search_text, tokenize='unicode61');
    CREATE TRIGGER memory_recent_jsonl_delete_fts AFTER DELETE ON memory_recent_jsonl_chunks
      BEGIN DELETE FROM memory_recent_jsonl_fts WHERE rowid = OLD.row_id; END;
  `,
} as const;
