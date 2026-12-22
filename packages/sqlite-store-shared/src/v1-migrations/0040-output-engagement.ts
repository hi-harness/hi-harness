import { OPEN_OUTPUT_ENGAGEMENT_INDEX_SQL } from '../schema.js';

export const outputEngagementMigration = {
  version: 40,
  name: 'output-engagement',
  sql: OPEN_OUTPUT_ENGAGEMENT_INDEX_SQL,
} as const;
