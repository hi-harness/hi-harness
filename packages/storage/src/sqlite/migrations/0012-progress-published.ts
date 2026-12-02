/**
 * Progress 只保留发布给用户的汇报：用 published 取代 notify_main。
 * 已有记录一律记为未发布，保留为目标历史，不进入动态、汇报配额或 Goal 上下文。
 */
export const progressPublishedMigration = {
  version: 12,
  name: 'progress-published',
  sql: `ALTER TABLE progress ADD COLUMN published INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE progress DROP COLUMN notify_main;
  CREATE INDEX progress_published ON progress(subject_type, subject_id, recorded_at)
    WHERE published = 1;`,
} as const;
