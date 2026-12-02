export const memoryTypeMigration = {
  version: 17,
  name: 'memory-type-filter',
  sql: `CREATE INDEX memory_documents_type ON memory_documents (
    tenant, account, agent, json_extract(document, '$.type')
  ) WHERE status = 'active';`,
} as const;
