export const schedulerTimingMigration = {
  version: 25,
  name: 'scheduler-timing',
  sql: `
    CREATE INDEX IF NOT EXISTS records_schedule_timing ON records (
      tenant, account, agent, json_extract(value, '$.ownerPrincipalId'), id,
      json_extract(value, '$.state'), json_extract(value, '$.nextFireAt'),
      json_extract(value, '$.pending.retryAt'), json_extract(value, '$.pending.parked'),
      json_extract(value, '$.pending.delivery.target'),
      json_extract(value, '$.source.goalId'), coalesce(json_extract(value, '$.deleted'), 0)
    ) WHERE collection = 'schedules';
    CREATE INDEX IF NOT EXISTS tasks_timing_page ON tasks (tenant_id, account_id, agent_id, task_id, state);
  `,
} as const;
