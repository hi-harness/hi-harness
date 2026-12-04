/**
 * Use published instead of notify_main to distinguish user-visible reports.
 * Keep legacy rows as unpublished Goal history outside the activity feed, quota, and Goal context.
 */
export const progressPublishedMigration = {
  version: 12,
  name: 'progress-published',
  sql: `ALTER TABLE progress ADD COLUMN published INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE progress DROP COLUMN notify_main;
  CREATE INDEX progress_published ON progress(subject_type, subject_id, recorded_at)
    WHERE published = 1;`,
} as const;
