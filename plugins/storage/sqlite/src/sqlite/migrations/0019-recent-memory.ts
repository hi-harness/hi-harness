export const recentMemoryMigration = {
  version: 19,
  name: 'recent-memory',
  sql: `
    CREATE TABLE memory_extraction_windows (
      window_id TEXT PRIMARY KEY NOT NULL,
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('hi', 'agent-main')),
      connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL, thread_key TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
      state TEXT NOT NULL CHECK (state IN ('open','sealed','processing','processed','skipped','failed')),
      opened_at INTEGER NOT NULL,
      last_received_at INTEGER NOT NULL,
      sealed_at INTEGER,
      claim_token TEXT,
      lease_until INTEGER
    ) STRICT;
    CREATE UNIQUE INDEX memory_recent_one_open_window
      ON memory_extraction_windows
        (tenant, account, agent, source_kind, connection_id, conversation_id, thread_key)
      WHERE state = 'open';
    CREATE INDEX memory_recent_windows_by_scope
      ON memory_extraction_windows (tenant, account, agent, state, sealed_at, window_id);

    CREATE TABLE memory_recent_messages (
      id INTEGER PRIMARY KEY,
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('hi', 'agent-main')),
      connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL, thread_key TEXT NOT NULL,
      source_message_id TEXT NOT NULL,
      source_revision INTEGER NOT NULL CHECK (source_revision >= 1),
      sent_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      author_id TEXT,
      author_role TEXT,
      reply_to_message_id TEXT,
      window_id TEXT REFERENCES memory_extraction_windows(window_id),
      state TEXT NOT NULL CHECK (state IN ('active','retracted')),
      body TEXT NOT NULL,
      UNIQUE (tenant, account, agent, source_kind, connection_id, conversation_id, source_message_id),
      CHECK ((state = 'active' AND window_id IS NOT NULL) OR
        (state = 'retracted' AND window_id IS NULL AND body = ''))
    ) STRICT;
    CREATE INDEX memory_recent_messages_by_window
      ON memory_recent_messages (window_id, sent_at, id);
    CREATE INDEX memory_recent_messages_by_scope_time
      ON memory_recent_messages
        (tenant, account, agent, source_kind, connection_id, conversation_id, sent_at DESC, id DESC)
      WHERE state = 'active';
    CREATE INDEX memory_recent_messages_by_expiry
      ON memory_recent_messages (expires_at, id);

    CREATE VIRTUAL TABLE memory_recent_fts USING fts5(search_text, tokenize='unicode61');
    CREATE TRIGGER memory_recent_delete_fts AFTER DELETE ON memory_recent_messages
      BEGIN DELETE FROM memory_recent_fts WHERE rowid = OLD.id; END;
  `,
} as const;
