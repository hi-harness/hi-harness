// Layout v2 schema version 1 preserves the released SQLite schema 35 table shapes.
// Each table, index and trigger belongs to one database. FTS shadow tables are created
// by SQLite. The six record tables share the definition in schema.ts.
export const baselineObjects = {
  shared: [
    {
      name: 'schema_migrations',
      sql: `CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT`,
    },
    {
      name: 'account_profiles',
      sql: `CREATE TABLE account_profiles (
    tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, display_name TEXT NOT NULL,
    PRIMARY KEY (tenant_id, account_id)
  ) STRICT`,
    },
    {
      name: 'accounts',
      sql: `CREATE TABLE "accounts" (
    tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE, password_hash TEXT, created_at TEXT NOT NULL,
    external_provider TEXT, external_subject TEXT,
    PRIMARY KEY (tenant_id, account_id),
    UNIQUE (external_provider, external_subject),
    CHECK ((password_hash IS NOT NULL AND external_provider IS NULL AND external_subject IS NULL)
      OR (password_hash IS NULL AND external_provider IS NOT NULL AND external_subject IS NOT NULL))
  ) STRICT`,
    },
    {
      name: 'account_sessions',
      sql: `CREATE TABLE "account_sessions" (
    token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    FOREIGN KEY (tenant_id, account_id) REFERENCES "accounts"(tenant_id, account_id)
  ) STRICT`,
    },
    {
      name: 'account_sessions_expiry',
      sql: `CREATE INDEX account_sessions_expiry ON account_sessions(expires_at)`,
    },
    {
      name: 'account_avatars',
      sql: `CREATE TABLE account_avatars (
    tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, data_url TEXT NOT NULL,
    PRIMARY KEY (tenant_id, account_id)
  ) STRICT`,
    },
    {
      name: 'local_guest_spaces',
      sql: `CREATE TABLE local_guest_spaces (
    tenant_id TEXT PRIMARY KEY, account_id TEXT NOT NULL
  ) STRICT`,
    },
  ],
  core: [
    {
      name: 'goals',
      sql: `CREATE TABLE goals (
    goal_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL DEFAULT 'default',
    owner_principal_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    domain TEXT DEFAULT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('outcome', 'ongoing')),
    home_conversation_id TEXT NOT NULL,
    done_when TEXT NOT NULL,
    rules_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'achieved', 'cancelled')),
    revision INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  , account_id TEXT NOT NULL DEFAULT '', agent_id TEXT NOT NULL DEFAULT '') STRICT`,
    },
    {
      name: 'goal_sessions',
      sql: `CREATE TABLE goal_sessions (
    goal_id TEXT PRIMARY KEY REFERENCES goals(goal_id),
    goal_session_id TEXT NOT NULL UNIQUE,
    plan_version INTEGER NOT NULL,
    checkpoint_version INTEGER NOT NULL,
    current_round_id TEXT,
    pending_event_ids TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('idle', 'planning', 'running', 'waiting', 'paused'))
  ) STRICT`,
    },
    {
      name: 'goals_scope_id',
      sql: `CREATE INDEX goals_scope_id ON goals(tenant_id,account_id,agent_id,goal_id)`,
    },
    {
      name: 'progress_legacy',
      sql: `CREATE TABLE progress_legacy(
  seq INT,
  progress_id TEXT,
  tenant_id TEXT,
  account_id TEXT,
  agent_id TEXT,
  owner_id TEXT,
  subject_type TEXT,
  subject_id TEXT,
  operation_id TEXT,
  summary TEXT,
  content TEXT,
  card_json TEXT,
  evidence_refs TEXT,
  actor_type TEXT,
  actor_id TEXT,
  run_id TEXT,
  conversation_id TEXT,
  recorded_at TEXT,
  published INT
)`,
    },
    {
      name: 'progress_legacy_subject',
      sql: `CREATE INDEX progress_legacy_subject ON progress_legacy(subject_type, subject_id, recorded_at DESC, progress_id DESC)`,
    },
    {
      name: 'progress',
      sql: `CREATE TABLE "progress" (
    seq INTEGER PRIMARY KEY,
    progress_id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    content TEXT NOT NULL,
    card_json TEXT,
    evidence_refs TEXT NOT NULL,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
    actor_id TEXT NOT NULL,
    run_id TEXT,
    recorded_at TEXT NOT NULL
  ) STRICT`,
    },
    {
      name: 'progress_op',
      sql: `CREATE UNIQUE INDEX progress_op ON progress(tenant_id, account_id, agent_id, operation_id)`,
    },
    {
      name: 'progress_feed',
      sql: `CREATE INDEX progress_feed ON progress(tenant_id, account_id, agent_id, owner_id, seq DESC)`,
    },
    {
      name: 'progress_subject',
      sql: `CREATE INDEX progress_subject ON progress(subject_type, subject_id, seq DESC)`,
    },
    {
      name: 'progress_window',
      sql: `CREATE INDEX progress_window ON progress(subject_type, subject_id, recorded_at DESC, progress_id DESC)`,
    },
    {
      name: 'task_confirmation_responses',
      sql: `CREATE TABLE task_confirmation_responses (
    confirmation_id TEXT PRIMARY KEY, task_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL, receipt TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
  ) STRICT`,
    },
    {
      name: 'task_confirmation_pending',
      sql: `CREATE INDEX task_confirmation_pending ON task_confirmation_responses(tenant_id,account_id,agent_id,principal_id,delivered)`,
    },
    {
      name: 'tasks',
      sql: `CREATE TABLE "tasks" (
    task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    goal_id TEXT REFERENCES goals(goal_id), conversation_id TEXT,
    worker TEXT NOT NULL CHECK(worker IN ('human','agent')),
    title TEXT NOT NULL, description TEXT NOT NULL, done_when TEXT NOT NULL, depends_on TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','in_progress','awaiting_confirmation','done','closed')),
    revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    check_at TEXT, due_at TEXT, confirmation TEXT,
    CHECK ((goal_id IS NULL) <> (conversation_id IS NULL)),
    CHECK ((state = 'awaiting_confirmation') = (confirmation IS NOT NULL)),
    CHECK (state <> 'awaiting_confirmation' OR worker = 'agent')
  ) STRICT`,
    },
    {
      name: 'tasks_goal_id',
      sql: `CREATE INDEX tasks_goal_id ON tasks(goal_id,task_id)`,
    },
    {
      name: 'tasks_conversation_id',
      sql: `CREATE INDEX tasks_conversation_id ON tasks(conversation_id,task_id)`,
    },
    {
      name: 'tasks_scope_state',
      sql: `CREATE INDEX tasks_scope_state ON tasks(tenant_id,account_id,agent_id,state,worker)`,
    },
    {
      name: 'records_schedule_timing',
      sql: `CREATE INDEX records_schedule_timing ON pa_core_records (
      tenant, account, agent, json_extract(value, '$.ownerPrincipalId'), id,
      json_extract(value, '$.state'), json_extract(value, '$.nextFireAt'),
      json_extract(value, '$.pending.retryAt'), json_extract(value, '$.pending.parked'),
      json_extract(value, '$.pending.delivery.target'),
      json_extract(value, '$.source.goalId'), coalesce(json_extract(value, '$.deleted'), 0)
    ) WHERE collection = 'schedules'`,
    },
    {
      name: 'tasks_timing_page',
      sql: `CREATE INDEX tasks_timing_page ON tasks (tenant_id, account_id, agent_id, task_id, state)`,
    },
    {
      name: 'output_index',
      sql: `CREATE TABLE output_index(tenant TEXT,account TEXT,agent TEXT,id TEXT,principal TEXT,fingerprint TEXT,run TEXT,merged TEXT,status TEXT,item TEXT,created TEXT,reserved TEXT,text INTEGER,outstanding INTEGER, PRIMARY KEY(tenant,account,agent,id)) WITHOUT ROWID`,
    },
    {
      name: 'output_index_scopes',
      sql: `CREATE TABLE output_index_scopes(tenant TEXT,account TEXT,agent TEXT,PRIMARY KEY(tenant,account,agent)) WITHOUT ROWID`,
    },
    {
      name: 'output_duplicate',
      sql: `CREATE INDEX output_duplicate ON output_index(tenant,account,agent,principal,fingerprint,run) WHERE merged IS NULL`,
    },
    {
      name: 'output_resume',
      sql: `CREATE INDEX output_resume ON output_index(tenant,account,agent,principal,id) WHERE outstanding=1`,
    },
    {
      name: 'output_children',
      sql: `CREATE INDEX output_children ON output_index(tenant,account,agent,principal,merged) WHERE merged IS NOT NULL`,
    },
    {
      name: 'output_history',
      sql: `CREATE INDEX output_history ON output_index(tenant,account,agent,principal,item,created DESC) WHERE status='written' AND merged IS NULL`,
    },
    {
      name: 'output_attention',
      sql: `CREATE INDEX output_attention ON output_index(tenant,account,agent,principal,created DESC) WHERE status='written' AND text=1 AND merged IS NULL`,
    },
    {
      name: 'output_reservations',
      sql: `CREATE INDEX output_reservations ON output_index(tenant,account,agent,principal,reserved DESC) WHERE reserved IS NOT NULL`,
    },
    {
      name: 'output_put_0',
      sql: `CREATE TRIGGER output_put_0 AFTER INSERT ON pa_core_records WHEN NEW.collection='output-requests'
        BEGIN INSERT INTO output_index (tenant,account,agent,id,principal,fingerprint,run,merged,status,item,created,reserved,text,outstanding) VALUES (NEW.tenant,NEW.account,NEW.agent,NEW.id,json_extract(NEW.value,'$.principalId'),json_extract(NEW.value,'$.fingerprint'),json_extract(NEW.value,'$.origin.runId'),json_extract(NEW.value,'$.mergedInto'),json_extract(NEW.value,'$.status'),coalesce(json_extract(NEW.value,'$.input.itemRef.type') || ':' || json_extract(NEW.value,'$.input.itemRef.id'), 'conversation:' || json_extract(NEW.value,'$.origin.conversationId')),json_extract(NEW.value,'$.createdAt'),json_extract(NEW.value,'$.reservedAt'),json_extract(NEW.value,'$.input.content.type')='text',(json_extract(NEW.value,'$.notifiedVersion')<json_extract(NEW.value,'$.version') OR (json_extract(NEW.value,'$.mergedInto') IS NULL AND json_extract(NEW.value,'$.status') IN ('accepted','reviewing','deferred','unknown_outcome')))) ON CONFLICT(tenant,account,agent,id) DO UPDATE SET principal=excluded.principal,fingerprint=excluded.fingerprint,run=excluded.run,merged=excluded.merged,status=excluded.status,item=excluded.item,created=excluded.created,reserved=excluded.reserved,text=excluded.text,outstanding=excluded.outstanding; END`,
    },
    {
      name: 'output_put_1',
      sql: `CREATE TRIGGER output_put_1 AFTER UPDATE OF value ON pa_core_records WHEN NEW.collection='output-requests'
        BEGIN INSERT INTO output_index (tenant,account,agent,id,principal,fingerprint,run,merged,status,item,created,reserved,text,outstanding) VALUES (NEW.tenant,NEW.account,NEW.agent,NEW.id,json_extract(NEW.value,'$.principalId'),json_extract(NEW.value,'$.fingerprint'),json_extract(NEW.value,'$.origin.runId'),json_extract(NEW.value,'$.mergedInto'),json_extract(NEW.value,'$.status'),coalesce(json_extract(NEW.value,'$.input.itemRef.type') || ':' || json_extract(NEW.value,'$.input.itemRef.id'), 'conversation:' || json_extract(NEW.value,'$.origin.conversationId')),json_extract(NEW.value,'$.createdAt'),json_extract(NEW.value,'$.reservedAt'),json_extract(NEW.value,'$.input.content.type')='text',(json_extract(NEW.value,'$.notifiedVersion')<json_extract(NEW.value,'$.version') OR (json_extract(NEW.value,'$.mergedInto') IS NULL AND json_extract(NEW.value,'$.status') IN ('accepted','reviewing','deferred','unknown_outcome')))) ON CONFLICT(tenant,account,agent,id) DO UPDATE SET principal=excluded.principal,fingerprint=excluded.fingerprint,run=excluded.run,merged=excluded.merged,status=excluded.status,item=excluded.item,created=excluded.created,reserved=excluded.reserved,text=excluded.text,outstanding=excluded.outstanding; END`,
    },
    {
      name: 'output_remove',
      sql: `CREATE TRIGGER output_remove AFTER DELETE ON pa_core_records WHEN OLD.collection='output-requests'
      BEGIN DELETE FROM output_index WHERE tenant=OLD.tenant AND account=OLD.account AND agent=OLD.agent AND id=OLD.id; END`,
    },
    {
      name: 'records_followup_conversation',
      sql: `CREATE INDEX records_followup_conversation ON pa_core_records (
    tenant, account, agent, json_extract(value,'$.owner'), json_extract(value,'$.conversationId'), json_extract(value,'$.state'), id
  ) WHERE collection='goal-followups'`,
    },
    {
      name: 'records_followup_status',
      sql: `CREATE INDEX records_followup_status ON pa_core_records (
    tenant, account, agent, id, json_extract(value,'$.owner'), json_extract(value,'$.pluginId'),
    json_extract(value,'$.ideaId'), json_extract(value,'$.state'), json_extract(value,'$.goalId')
  ) WHERE collection='goal-followups'`,
    },
  ],
  events: [
    {
      name: 'records_event_time',
      sql: `CREATE INDEX records_event_time ON event_records (
    tenant, account, agent,
    julianday(json_extract(value, '$.received.event.timestamp')) DESC,
    id DESC
  ) WHERE collection = 'events'`,
    },
    {
      name: 'records_event_source_time',
      sql: `CREATE INDEX records_event_source_time ON event_records (
    tenant, account, agent,
    json_extract(value, '$.received.event.client.detail.plugin_id'),
    json_extract(value, '$.received.event.client.detail.connection_id'),
    json_extract(value, '$.received.event.client.app'),
    julianday(json_extract(value, '$.received.event.timestamp')) DESC,
    id DESC
  ) WHERE collection = 'events'`,
    },
    {
      name: 'records_diagnostic_decision_time',
      sql: `CREATE INDEX records_diagnostic_decision_time ON event_records (tenant,account,agent,collection,julianday(CASE WHEN coalesce(value->>'$.evaluatedAt',value->>'$.createdAt',
  value->>'$.batch.events[0].receive_timestamp',value->>'$.input.events[0].event.timestamp',
  value->>'$.result.events[0].event.timestamp') GLOB '[0-9]*' THEN coalesce(value->>'$.evaluatedAt',value->>'$.createdAt',
  value->>'$.batch.events[0].receive_timestamp',value->>'$.input.events[0].event.timestamp',
  value->>'$.result.events[0].event.timestamp') END)) WHERE collection IN ('event_batches','event_deliveries') AND json_valid(value)`,
    },
    {
      name: 'records_inbox_target_time',
      sql: `CREATE INDEX records_inbox_target_time ON event_records (
      tenant, account, agent, json_array(json_extract(value,'$.target.type'),json_extract(value,'$.target.id')),
      json_extract(value,'$.enqueuedAt'), id, json_extract(value,'$.tag'), json_extract(value,'$.eventId')
    ) WHERE collection='event_inbox'`,
    },
    {
      name: 'records_inbox_event',
      sql: `CREATE INDEX records_inbox_event ON event_records (tenant,account,agent,json_extract(value,'$.eventId'))
      WHERE collection='event_inbox'`,
    },
    {
      name: 'records_delivery_target',
      sql: `CREATE INDEX records_delivery_target ON event_records (
      tenant,account,agent,json_array(json_extract(value,'$.delivery.target.type'),json_extract(value,'$.delivery.target.id')),
      id,json_extract(value,'$.state')
    ) WHERE collection='event_delivery_queue'`,
    },
  ],
  conversations: [
    {
      name: 'records_chat_main_view',
      sql: `CREATE INDEX records_chat_main_view ON conversation_records (tenant,account,agent)
      WHERE collection='conversation-views' AND coalesce(json_extract(value,'$.purpose'),'main') NOT IN ('goal','history')`,
    },
    {
      name: 'records_chat_goal_view',
      sql: `CREATE INDEX records_chat_goal_view ON conversation_records (tenant,account,agent,json_extract(value,'$.goalId'))
      WHERE collection='conversation-views' AND json_extract(value,'$.goalId') IS NOT NULL`,
    },
    {
      name: 'records_chat_history_view',
      sql: `CREATE INDEX records_chat_history_view ON conversation_records (tenant,account,agent,json_extract(value,'$.historySession.profileId'),json_extract(value,'$.historySession.nativeSessionId'))
      WHERE collection='conversation-views' AND json_extract(value,'$.purpose')='history'`,
    },
    {
      name: 'records_chat_message_order',
      sql: `CREATE INDEX records_chat_message_order ON conversation_records (tenant,account,agent)
      WHERE collection='conversation-messages'`,
    },
    {
      name: 'records_chat_message_seq',
      sql: `CREATE INDEX records_chat_message_seq ON conversation_records (tenant,account,agent,json_extract(value,'$.conversationId'),json_extract(value,'$.seq'),json_extract(value,'$.messageId'))
      WHERE collection='conversation-messages'`,
    },
    {
      name: 'records_chat_message_id',
      sql: `CREATE INDEX records_chat_message_id ON conversation_records (tenant,account,agent,json_extract(value,'$.messageId'),json_extract(value,'$.conversationId'),json_extract(value,'$.seq'))
      WHERE collection='conversation-messages'`,
    },
    {
      name: 'records_chat_message_time',
      sql: `CREATE INDEX records_chat_message_time ON conversation_records (tenant,account,agent,CASE WHEN json_extract(value,'$.createdAt') GLOB '[0-9]*' THEN julianday(json_extract(value,'$.createdAt')) END)
      WHERE collection='conversation-messages'`,
    },
    {
      name: 'records_chat_message_source',
      sql: `CREATE INDEX records_chat_message_source ON conversation_records (tenant,account,agent,json_extract(value,'$.sourceRef'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.sourceRef') IS NOT NULL`,
    },
    {
      name: 'records_chat_message_steering',
      sql: `CREATE INDEX records_chat_message_steering ON conversation_records (tenant,account,agent,json_extract(value,'$.steering.runId'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.steering.runId') IS NOT NULL`,
    },
    {
      name: 'records_chat_message_request',
      sql: `CREATE INDEX records_chat_message_request ON conversation_records (tenant,account,agent,json_extract(value,'$.userInputRequest.runId'),json_extract(value,'$.userInputRequest.requestId'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.userInputRequest.runId') IS NOT NULL`,
    },
    {
      name: 'records_chat_message_reply',
      sql: `CREATE INDEX records_chat_message_reply ON conversation_records (tenant,account,agent,json_extract(value,'$.userInputReply.runId'),json_extract(value,'$.userInputReply.requestId'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.userInputReply.runId') IS NOT NULL`,
    },
    {
      name: 'records_chat_message_human_time',
      sql: `CREATE INDEX records_chat_message_human_time ON conversation_records (tenant,account,agent,json_extract(value,'$.createdAt'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.role')='user' AND json_extract(value,'$.origin') IS NULL`,
    },
    {
      name: 'records_chat_message_decision',
      sql: `CREATE INDEX records_chat_message_decision ON conversation_records (tenant,account,agent,json_extract(value,'$.conversationId'),json_extract(value,'$.seq'))
      WHERE collection='conversation-messages' AND (json_extract(value,'$.role')<>'system'
        OR json_extract(value,'$.sourceRef') GLOB 'goal:*' OR json_extract(value,'$.sourceRef') GLOB 'speak:*')`,
    },
    {
      name: 'records_chat_message_card_response',
      sql: `CREATE INDEX records_chat_message_card_response ON conversation_records (tenant,account,agent,json_extract(value,'$.conversationId'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.cardResponse') IS NOT NULL`,
    },
    {
      name: 'records_chat_work_conversation',
      sql: `CREATE INDEX records_chat_work_conversation ON conversation_records (tenant,account,agent,json_extract(value,'$.view.conversationId')) WHERE collection='conversation-work'`,
    },
    {
      name: 'records_chat_work_unfinished',
      sql: `CREATE INDEX records_chat_work_unfinished ON conversation_records (tenant,account,agent,json_extract(value,'$.view.conversationId'))
      WHERE collection='conversation-work' AND json_extract(value,'$.phase')<>'settled'`,
    },
    {
      name: 'records_chat_work_nonterminal',
      sql: `CREATE INDEX records_chat_work_nonterminal ON conversation_records (tenant,account,agent,json_extract(value,'$.view.conversationId')) WHERE collection='conversation-work'
      AND json_extract(value,'$.view.state') NOT IN ('succeeded','failed','cancelled')`,
    },
    {
      name: 'records_chat_work_history_exceptions',
      sql: `CREATE INDEX records_chat_work_history_exceptions ON conversation_records (tenant,account,agent,json_extract(value,'$.view.conversationId'))
      WHERE collection='conversation-work' AND (json_extract(value,'$.background') IS NOT NULL
        OR json_extract(value,'$.outcomeUnconfirmed')=1 OR json_extract(value,'$.phase')<>'settled'
        OR json_extract(value,'$.view.state')='cancelled')`,
    },
    {
      name: 'records_chat_work_message',
      sql: `CREATE INDEX records_chat_work_message ON conversation_records (tenant,account,agent,json_extract(value,'$.view.messageId')) WHERE collection='conversation-work'`,
    },
    {
      name: 'records_chat_work_run',
      sql: `CREATE INDEX records_chat_work_run ON conversation_records (tenant,account,agent,json_extract(value,'$.view.runId'),json_extract(value,'$.view.conversationId'))
      WHERE collection='conversation-work' AND json_extract(value,'$.view.runId') IS NOT NULL`,
    },
    {
      name: 'records_chat_work_client',
      sql: `CREATE INDEX records_chat_work_client ON conversation_records (tenant,account,agent,json_extract(value,'$.view.conversationId'),json_extract(value,'$.clientMessageId'))
      WHERE collection='conversation-work'`,
    },
    {
      name: 'records_chat_work_time',
      sql: `CREATE INDEX records_chat_work_time ON conversation_records (tenant,account,agent,CASE WHEN json_extract(value,'$.view.updatedAt') GLOB '[0-9]*' THEN julianday(json_extract(value,'$.view.updatedAt')) END) WHERE collection='conversation-work'`,
    },
    {
      name: 'records_chat_delivery_message',
      sql: `CREATE INDEX records_chat_delivery_message ON conversation_records (tenant,account,agent,json_extract(value,'$.messageId')) WHERE collection='conversation-deliveries'`,
    },
    {
      name: 'records_chat_runs_conversation',
      sql: `CREATE INDEX records_chat_runs_conversation ON conversation_records (tenant,account,agent,json_extract(value,'$'),id) WHERE collection='conversation-run-index'`,
    },
    {
      name: 'records_diagnostic_run_time',
      sql: `CREATE INDEX records_diagnostic_run_time ON conversation_records (tenant,account,agent,collection,coalesce(julianday(CASE WHEN value->>'$.run.endedAt' GLOB '[0-9]*' THEN value->>'$.run.endedAt' END),1e99),julianday(CASE WHEN value->>'$.run.startedAt' GLOB '[0-9]*' THEN value->>'$.run.startedAt' END)) WHERE collection='conversation-run-details' AND json_valid(value) AND value->>'$.run.startedAt' IS NOT NULL`,
    },
  ],
  stats: [
    {
      name: 'model_usage',
      sql: `CREATE TABLE model_usage (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      id TEXT NOT NULL, occurred_at TEXT NOT NULL, sequence INTEGER NOT NULL,
      scenario TEXT NOT NULL, session_id TEXT NOT NULL, title TEXT NOT NULL,
      model TEXT, provider TEXT,
      input_tokens INTEGER CHECK(input_tokens >= 0),
      output_tokens INTEGER CHECK(output_tokens >= 0),
      cache_read_tokens INTEGER CHECK(cache_read_tokens >= 0),
      cache_write_tokens INTEGER CHECK(cache_write_tokens >= 0),
      reasoning_tokens INTEGER CHECK(reasoning_tokens >= 0), source TEXT NOT NULL DEFAULT 'unknown'
      CHECK(source IN ('user', 'background', 'unknown')),
      PRIMARY KEY(tenant, account, agent, id)
    ) STRICT`,
    },
    {
      name: 'model_usage_scope_time',
      sql: `CREATE INDEX model_usage_scope_time ON model_usage(tenant, account, agent, occurred_at)`,
    },
    {
      name: 'model_usage_account_source_time',
      sql: `CREATE INDEX model_usage_account_source_time ON model_usage(tenant, account, source, occurred_at)`,
    },
    {
      name: 'prompt_capture_enabled',
      sql: `CREATE TABLE prompt_capture_enabled (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, principal TEXT NOT NULL,
      enabled_at TEXT NOT NULL,
      PRIMARY KEY(tenant, account, agent, principal)
    ) STRICT`,
    },
    {
      name: 'prompt_captures',
      sql: `CREATE TABLE prompt_captures (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, principal TEXT NOT NULL,
      id TEXT NOT NULL PRIMARY KEY, observation_id TEXT NOT NULL,
      captured_at TEXT NOT NULL, source TEXT NOT NULL, sections TEXT NOT NULL,
      body BLOB NOT NULL
    ) STRICT`,
    },
    {
      name: 'prompt_captures_scope',
      sql: `CREATE INDEX prompt_captures_scope ON prompt_captures(tenant, account, agent, principal, observation_id)`,
    },
    {
      name: 'prompt_captures_time',
      sql: `CREATE INDEX prompt_captures_time ON prompt_captures(captured_at)`,
    },
  ],
  memory: [
    {
      name: 'memory_documents',
      sql: `CREATE TABLE memory_documents (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, id TEXT NOT NULL,
      revision INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','deleted')),
      document TEXT, content_hash TEXT, context TEXT NOT NULL,
      keyword_version TEXT NOT NULL, vector_profile TEXT, graph_profile TEXT,
      vector_state TEXT NOT NULL, graph_state TEXT NOT NULL,
      vector_reason TEXT, graph_reason TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,id)
    )`,
    },
    {
      name: 'memory_operations',
      sql: `CREATE TABLE memory_operations (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, principal TEXT NOT NULL,
      operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, receipt TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,principal,operation_id)
    )`,
    },
    {
      name: 'memory_chunks',
      sql: `CREATE TABLE memory_chunks (
      rowid INTEGER PRIMARY KEY,
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      memory_id TEXT NOT NULL, revision INTEGER NOT NULL, chunk_id TEXT NOT NULL,
      value TEXT NOT NULL,
      UNIQUE(tenant,account,agent,memory_id,chunk_id),
      FOREIGN KEY(tenant,account,agent,memory_id) REFERENCES memory_documents(tenant,account,agent,id)
    )`,
    },
    {
      name: 'memory_chunks_resource',
      sql: `CREATE INDEX memory_chunks_resource ON memory_chunks(tenant,account,agent,memory_id,revision)`,
    },
    {
      name: 'memory_fts',
      sql: `CREATE VIRTUAL TABLE memory_fts USING fts5(title_tokens, search_text, tokenize='unicode61')`,
    },
    {
      name: 'memory_vectors',
      sql: `CREATE TABLE memory_vectors (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      memory_id TEXT NOT NULL, revision INTEGER NOT NULL, profile TEXT NOT NULL,
      chunk_id TEXT NOT NULL, segment_id TEXT NOT NULL, source_span TEXT, vector TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,memory_id,profile,chunk_id,segment_id)
    )`,
    },
    {
      name: 'memory_vectors_scope',
      sql: `CREATE INDEX memory_vectors_scope ON memory_vectors(tenant,account,agent,profile)`,
    },
    {
      name: 'memory_graph',
      sql: `CREATE TABLE memory_graph (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      memory_id TEXT NOT NULL, revision INTEGER NOT NULL, profile TEXT NOT NULL,
      fact_id TEXT NOT NULL, chunk_id TEXT NOT NULL, fact TEXT NOT NULL, vector BLOB,
      PRIMARY KEY(tenant,account,agent,memory_id,profile,fact_id)
    )`,
    },
    {
      name: 'memory_graph_scope',
      sql: `CREATE INDEX memory_graph_scope ON memory_graph(tenant,account,agent,profile)`,
    },
    {
      name: 'memory_jobs',
      sql: `CREATE TABLE memory_jobs (
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
      memory_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL,
      profile TEXT NOT NULL, state TEXT NOT NULL, claim_token TEXT, context TEXT NOT NULL,
      reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(tenant,account,agent,memory_id,revision,kind,profile)
    )`,
    },
    {
      name: 'memory_jobs_queue',
      sql: `CREATE INDEX memory_jobs_queue ON memory_jobs(state,kind,profile,created_at,id)`,
    },
    {
      name: 'memory_documents_type',
      sql: `CREATE INDEX memory_documents_type ON memory_documents (
    tenant, account, agent, json_extract(document, '$.type')
  ) WHERE status = 'active'`,
    },
    {
      name: 'memory_entity_links',
      sql: `CREATE TABLE memory_entity_links (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, profile TEXT NOT NULL,
      left_key TEXT NOT NULL, right_key TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK(verdict IN ('same','different')),
      decided_at TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,profile,left_key,right_key),
      CHECK(left_key < right_key)
    )`,
    },
    {
      name: 'memory_fact_links',
      sql: `CREATE TABLE memory_fact_links (
      tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, profile TEXT NOT NULL,
      effect_fact TEXT NOT NULL, cause_fact TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK(verdict IN ('causal','not_causal')),
      decided_at TEXT NOT NULL,
      PRIMARY KEY(tenant,account,agent,profile,effect_fact,cause_fact)
    )`,
    },
    {
      name: 'memory_extraction_windows',
      sql: `CREATE TABLE memory_extraction_windows (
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
    ) STRICT`,
    },
    {
      name: 'memory_recent_one_open_window',
      sql: `CREATE UNIQUE INDEX memory_recent_one_open_window
      ON memory_extraction_windows
        (tenant, account, agent, source_kind, connection_id, conversation_id, thread_key)
      WHERE state = 'open'`,
    },
    {
      name: 'memory_recent_windows_by_scope',
      sql: `CREATE INDEX memory_recent_windows_by_scope
      ON memory_extraction_windows (tenant, account, agent, state, sealed_at, window_id)`,
    },
    {
      name: 'memory_recent_messages',
      sql: `CREATE TABLE memory_recent_messages (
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
    ) STRICT`,
    },
    {
      name: 'memory_recent_messages_by_window',
      sql: `CREATE INDEX memory_recent_messages_by_window
      ON memory_recent_messages (window_id, sent_at, id)`,
    },
    {
      name: 'memory_recent_messages_by_scope_time',
      sql: `CREATE INDEX memory_recent_messages_by_scope_time
      ON memory_recent_messages
        (tenant, account, agent, source_kind, connection_id, conversation_id, sent_at DESC, id DESC)
      WHERE state = 'active'`,
    },
    {
      name: 'memory_recent_messages_by_expiry',
      sql: `CREATE INDEX memory_recent_messages_by_expiry
      ON memory_recent_messages (expires_at, id)`,
    },
    {
      name: 'memory_recent_fts',
      sql: `CREATE VIRTUAL TABLE memory_recent_fts USING fts5(search_text, tokenize='unicode61')`,
    },
    {
      name: 'memory_recent_delete_fts',
      sql: `CREATE TRIGGER memory_recent_delete_fts AFTER DELETE ON memory_recent_messages
      BEGIN DELETE FROM memory_recent_fts WHERE rowid = OLD.id; END`,
    },
    {
      name: 'memory_recent_jsonl_imports',
      sql: `CREATE TABLE memory_recent_jsonl_imports (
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
    ) STRICT`,
    },
    {
      name: 'memory_recent_jsonl_chunks',
      sql: `CREATE TABLE memory_recent_jsonl_chunks (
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
    ) STRICT`,
    },
    {
      name: 'memory_recent_jsonl_scope_time',
      sql: `CREATE INDEX memory_recent_jsonl_scope_time
      ON memory_recent_jsonl_chunks (tenant, account, agent, indexed_at DESC, row_id DESC)`,
    },
    {
      name: 'memory_recent_messages_all_scope_time',
      sql: `CREATE INDEX memory_recent_messages_all_scope_time
      ON memory_recent_messages (tenant, account, agent, sent_at DESC, id DESC)
      WHERE state = 'active'`,
    },
    {
      name: 'memory_recent_jsonl_fts',
      sql: `CREATE VIRTUAL TABLE memory_recent_jsonl_fts USING fts5(search_text, tokenize='unicode61')`,
    },
    {
      name: 'memory_recent_jsonl_delete_fts',
      sql: `CREATE TRIGGER memory_recent_jsonl_delete_fts AFTER DELETE ON memory_recent_jsonl_chunks
      BEGIN DELETE FROM memory_recent_jsonl_fts WHERE rowid = OLD.row_id; END`,
    },
    {
      name: 'memory_graph_settings',
      sql: `CREATE TABLE memory_graph_settings (
      tenant TEXT NOT NULL,
      account TEXT NOT NULL,
      agent TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      PRIMARY KEY (tenant, account, agent)
    ) STRICT`,
    },
    {
      name: 'records_wiki_date',
      sql: `CREATE INDEX records_wiki_date ON memory_records
      (tenant,account,agent,json_extract(value,'$.createdAt') DESC,id) WHERE collection='memory-documents' AND
  (json_extract(value,'$.type') <> 'observation' OR json_extract(value,'$.importance') IS NOT NULL)`,
    },
    {
      name: 'records_wiki_type_date',
      sql: `CREATE INDEX records_wiki_type_date ON memory_records
      (tenant,account,agent,json_extract(value,'$.type'),json_extract(value,'$.createdAt') DESC,id) WHERE collection='memory-documents' AND
  (json_extract(value,'$.type') <> 'observation' OR json_extract(value,'$.importance') IS NOT NULL)`,
    },
  ],
} as const;
