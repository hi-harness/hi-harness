export const eventTimeIndexMigration = {
  version: 8,
  name: 'event-time-index',
  sql: `CREATE INDEX records_event_time ON records (
    tenant, account, agent,
    julianday(json_extract(value, '$.received.event.timestamp')) DESC,
    id DESC
  ) WHERE collection = 'events';`,
} as const;
