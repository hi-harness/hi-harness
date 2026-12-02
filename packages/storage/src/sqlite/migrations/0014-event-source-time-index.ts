export const eventSourceTimeIndexMigration = {
  version: 14,
  name: 'event-source-time-index',
  sql: `CREATE INDEX records_event_source_time ON records (
    tenant, account, agent,
    json_extract(value, '$.received.event.client.detail.plugin_id'),
    json_extract(value, '$.received.event.client.detail.connection_id'),
    json_extract(value, '$.received.event.client.app'),
    julianday(json_extract(value, '$.received.event.timestamp')) DESC,
    id DESC
  ) WHERE collection = 'events';`,
} as const;
