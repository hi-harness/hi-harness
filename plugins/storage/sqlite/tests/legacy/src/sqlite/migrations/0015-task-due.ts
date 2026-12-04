/**
 * Add optional check and due times. Store ISO 8601 offsets and compare absolute times.
 *
 * Legacy task mapping:
 * - Leave check_at and due_at null. Descriptions do not provide reliable deadlines.
 * - Legacy tasks remain visible but do not trigger deadline checks.
 * - The agent may confirm dates on the next Goal follow-up and update the deadline fields.
 *   This preserves the original description.
 * - Keep the agent worker set by migration 0011. Update human work through tasks_edit.
 */
export const taskDueMigration = {
  version: 15,
  name: 'task-due',
  sql: `ALTER TABLE tasks ADD COLUMN check_at TEXT;
  ALTER TABLE tasks ADD COLUMN due_at TEXT;`,
} as const;
