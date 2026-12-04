// Both indexes exclude unscored observations, including records written before this migration.
const visible = `collection='memory-documents' AND
  (json_extract(value,'$.type') <> 'observation' OR json_extract(value,'$.importance') IS NOT NULL)`;
export const wikiBrowseMigration = {
  version: 26,
  name: 'wiki-browse',
  sql: `
    CREATE INDEX IF NOT EXISTS records_wiki_date ON records
      (tenant,account,agent,json_extract(value,'$.createdAt') DESC,id) WHERE ${visible};
    CREATE INDEX IF NOT EXISTS records_wiki_type_date ON records
      (tenant,account,agent,json_extract(value,'$.type'),json_extract(value,'$.createdAt') DESC,id) WHERE ${visible};
  `,
} as const;
