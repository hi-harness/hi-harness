import { DEVICE_GRANTS_INDEX_STATEMENTS, DEVICE_GRANTS_TABLE_SQL } from '../schema.js';

export const deviceGrantsMigration = {
  version: 39,
  name: 'device-grants',
  sql: `${DEVICE_GRANTS_TABLE_SQL}
ALTER TABLE account_sessions ADD COLUMN device_id TEXT REFERENCES device_grants(device_id);
${DEVICE_GRANTS_INDEX_STATEMENTS.join('\n')}`,
} as const;
