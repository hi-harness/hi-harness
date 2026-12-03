export const memoryGraphSettingsMigration = {
  version: 21,
  name: 'memory-graph-settings',
  sql: `
    CREATE TABLE memory_graph_settings (
      tenant TEXT NOT NULL,
      account TEXT NOT NULL,
      agent TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      PRIMARY KEY (tenant, account, agent)
    ) STRICT;
  `,
} as const;
