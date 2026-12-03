const eventQueueIndexes = [
  {
    name: 'records_inbox_target_time',
    sql: `CREATE INDEX IF NOT EXISTS records_inbox_target_time ON records (
      tenant, account, agent, json_array(json_extract(value,'$.target.type'),json_extract(value,'$.target.id')),
      json_extract(value,'$.enqueuedAt'), id, json_extract(value,'$.tag'), json_extract(value,'$.eventId')
    ) WHERE collection='event_inbox';`,
  },
  {
    name: 'records_inbox_event',
    sql: `CREATE INDEX IF NOT EXISTS records_inbox_event ON records (tenant,account,agent,json_extract(value,'$.eventId'))
      WHERE collection='event_inbox';`,
  },
  {
    name: 'records_delivery_target',
    sql: `CREATE INDEX IF NOT EXISTS records_delivery_target ON records (
      tenant,account,agent,json_array(json_extract(value,'$.delivery.target.type'),json_extract(value,'$.delivery.target.id')),
      id,json_extract(value,'$.state')
    ) WHERE collection='event_delivery_queue';`,
  },
] as const;

export const eventQueuesMigration = {
  version: 31,
  name: 'event-queue-projections',
  indexes: eventQueueIndexes,
  sql: eventQueueIndexes.map((index) => index.sql).join('\n'),
} as const;
