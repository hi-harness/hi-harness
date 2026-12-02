/**
 * Task 增加警戒线与死线，可空。时间以 ISO 8601 带时区偏移存储，宿主按绝对时刻比较。
 *
 * 旧 Task 的映射规则：
 * - check_at、due_at 一律 NULL。没有可靠依据从 description 的散文里解析期限，编造时间会
 *   被当成用户承诺，因此不做文本推断。
 * - 旧 Task 因此归入「无时间约束」桶：继续出现在任务列表里，不触发到期巡检。
 * - 旧描述的期限由 Agent 在下次推进该目标时读出，确认后写回 due_at / check_at；
 *   这是任务定义更新，不改 description。
 * - worker 沿用 0011 的回填结果（旧的 Goal 任务都是 agent）；需要区分人类待办时由
 *   tasks_edit 改 worker，迁移不做推断。
 */
export const taskDueMigration = {
  version: 15,
  name: 'task-due',
  sql: `ALTER TABLE tasks ADD COLUMN check_at TEXT;
  ALTER TABLE tasks ADD COLUMN due_at TEXT;`,
} as const;
