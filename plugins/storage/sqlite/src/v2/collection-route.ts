/** Physical destination for scoped business records. Kept independent of the legacy plug-in. */
export type SqliteV2Domain = 'shared' | 'core' | 'events' | 'conversations' | 'stats' | 'memory';
export type SqliteV2AgentDomain = Exclude<SqliteV2Domain, 'shared'>;

const collections: Readonly<Record<SqliteV2Domain, readonly string[]>> = {
  shared: ['agent_directory_v1', 'background-budget'],
  core: [
    'channel_sync',
    'channel_sync_background',
    'codex-project-directories',
    'computer-use-app-grants',
    'connections',
    'decision-model-settings',
    'default-schedules',
    'event-processing-settings',
    'goal-followups',
    'outbox',
    'output-requests',
    'output-settings',
    'plugin_registry_v1',
    'runtime-model-configurations',
    'schedules',
    'task-nudge',
    'task-nudge-targets',
    'xhs-default-goal-upgrades',
    'xhs-dibp-receipts',
    'xhs-dibp-remote-keys',
    'xhs-dibp-session-runs',
    'xhs-dibp-sessions',
    'xhs-dibp-threads',
    'xhs-first-run',
  ],
  events: [
    'channel_event_batches',
    'event_batches',
    'event_deliveries',
    'event_delivery_queue',
    'event_inbox',
    'event_legacy_archive',
    'event_queue',
    'event_requests',
    'event_source_progress',
    'event_storage',
    'events',
    'memory-event-admissions',
    'memory-event-queue',
  ],
  conversations: [
    'agent-inactive-runtime-permissions',
    'agent-runtime-selection',
    'artifact-calls',
    'codex-sidechat-model-forks',
    'conversation-artifacts',
    'conversation-bindings',
    'conversation-budget-feedback',
    'conversation-changes',
    'conversation-control',
    'conversation-creations',
    'conversation-deliveries',
    'conversation-executions',
    'conversation-external',
    'conversation-messages',
    'conversation-model-upgrades',
    'conversation-record-sequence',
    'conversation-reply-fallbacks',
    'conversation-run-details',
    'conversation-run-index',
    'conversation-runs',
    'conversation-runtime-selection',
    'conversation-runtime-sessions',
    'conversation-steering',
    'conversation-usage-outbox',
    'conversation-views',
    'conversation-work',
    'conversation-work-requests',
    'debug_execution_v1',
    'goal-runtime-model',
    'hi-bot-forward-quotes',
    'hi-bot-reply-references',
    'runtime-subagent-results',
    'sidechat-folders',
  ],
  stats: ['model-call-receipts', 'runtime-hooks'],
  memory: [
    'memory-batches',
    'memory-documents',
    'memory-embeddings',
    'memory-generation-config',
    'memory-processing',
    'memory-recall-pending',
    'memory-recall-projection',
    'memory-sources',
    'memory-state',
    'memory-wiki-pending',
  ],
};

const routes = new Map(
  (Object.keys(collections) as SqliteV2Domain[]).flatMap((domain) =>
    collections[domain].map((collection) => [collection, domain] as const),
  ),
);

function checkpointDomain(id: string): SqliteV2AgentDomain {
  let key: unknown;
  try {
    key = JSON.parse(id) as unknown;
  } catch {
    throw new Error('storage_v2_invalid_checkpoint_key');
  }
  if (
    !Array.isArray(key) ||
    (key.length !== 2 && key.length !== 3) ||
    !key.every((part) => typeof part === 'string' && part.length > 0)
  )
    throw new Error('storage_v2_invalid_checkpoint_key');
  const group = key[2] as string | undefined;
  // The channel host shares the legacy collection with configuration and send receipts.
  // The acquisition cursors, including connector-defined groups, belong with event ingestion.
  return group &&
    /^(?:prefs_|send_|send_route_|mail_send_|priority-|watch-)[a-f0-9]{64}$/.test(group)
    ? 'core'
    : 'events';
}

export function collectionDomains(
  agent: string,
  collection: string,
  id?: string,
): readonly SqliteV2Domain[] {
  if (agent && collection === 'channel_checkpoints')
    return id === undefined ? ['core', 'events'] : [checkpointDomain(id)];
  const domain =
    routes.get(collection) ??
    (agent &&
    (/^task-nudge-batches:[a-f0-9]+$/.test(collection) ||
      /^plugin:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(collection))
      ? 'core'
      : undefined);
  if (!domain) throw new Error('storage_v2_unmapped_collection: ' + collection);
  if ((domain === 'shared') !== (agent === ''))
    throw new Error('storage_v2_invalid_collection_scope: ' + collection);
  return [domain];
}

export function recordDomain(agent: string, collection: string, id: string): SqliteV2Domain {
  return collectionDomains(agent, collection, id)[0]!;
}
