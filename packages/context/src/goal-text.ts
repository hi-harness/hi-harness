import {
  formatTaskTime,
  hostTimezone,
  type GoalContext,
  type GoalContextSnapshot,
} from '@hh/contracts';
import {
  prepareTaskDisplay,
  renderTaskLine,
  taskBucketLabels,
  taskBucketOrder,
  taskOverflowNotices,
  taskTimeText,
  truncateTaskDescription,
} from './task-view.js';

const list = (items: readonly string[]) => items.map((item, index) => `${index + 1}. ${item}`);
const definitionLabels = {
  title: '标题',
  kind: '类型',
  state: '状态',
  domain: '领域',
  description: '描述',
} as const;

/** Business values only: bookkeeping changes do not produce model-facing updates. */
export function goalContextSnapshot({ goal, tasks, progress }: GoalContext): GoalContextSnapshot {
  return {
    goalId: goal.goalId,
    revision: goal.revision,
    definition: {
      title: goal.title,
      kind: goal.kind,
      state: goal.state,
      domain: goal.domain,
      description: goal.description,
    },
    rules: [...goal.rules],
    doneWhen: [...goal.doneWhen],
    tasks: tasks.map(
      ({
        taskId,
        revision,
        worker,
        title,
        description,
        doneWhen,
        blockedBy,
        checkAt,
        dueAt,
        state,
        confirmation,
      }) => ({
        taskId,
        revision,
        worker,
        state,
        confirmation: confirmation ?? null,
        title,
        description,
        doneWhen: [...doneWhen],
        blockedBy: [...blockedBy],
        checkAt,
        dueAt,
      }),
    ),
    progress: progress.map(({ progressId, recordedAt, summary, content }) => ({
      progressId,
      recordedAt,
      summary,
      content,
    })),
  };
}

function definitionLine(key: keyof GoalContextSnapshot['definition'], value: string | null) {
  return `${definitionLabels[key]}：${key === 'kind' ? (value === 'ongoing' ? '持续关注' : '有明确终点') : value || '（无）'}`;
}

export const workerLabel = (worker: 'human' | 'agent' | undefined) =>
  worker === 'human' ? '人类待办' : 'Agent 待办';

function deltaTaskLines(
  task: GoalContextSnapshot['tasks'][number],
  prefix: string,
  timezone: string,
) {
  return [
    `${prefix} [${task.taskId}] ${task.title}（${workerLabel(task.worker)}，revision=${task.revision}）${taskTimeText({ checkAt: task.checkAt ?? null, dueAt: task.dueAt ?? null }, timezone)}`,
    ...(task.description ? [`  ${truncateTaskDescription(task.description)}`] : []),
    ...(task.doneWhen.length ? [`  完成条件：${task.doneWhen.join('；')}`] : []),
    ...(task.blockedBy.length ? [`  被这些任务阻塞：${task.blockedBy.join('、')}`] : []),
  ];
}

/** 任务段落：按时间桶分组，按条数分层降级，逾期过久的只计数。 */
function renderTasks(tasks: GoalContextSnapshot['tasks'], now: number, timezone: string): string {
  if (!tasks.length) return '未完成任务：\n（无）';
  const { visible, longOverdue } = prepareTaskDisplay(tasks, now, timezone);
  const human = tasks.filter((task) => (task.worker ?? 'agent') === 'human').length;
  const lines = [
    `未完成任务 ${tasks.length} 项：人类驱动 ${human} 项（你负责提醒与状态维护）、Agent 驱动 ${tasks.length - human} 项（你负责端到端完成）。`,
  ];
  let index = 0;
  for (const bucket of taskBucketOrder) {
    const group = visible.filter((entry) => entry.bucket === bucket);
    if (!group.length) continue;
    lines.push('', `${taskBucketLabels[bucket]}：`);
    for (const { task } of group) lines.push(renderTaskLine(task, index++, timezone, workerLabel));
  }
  const notices = taskOverflowNotices(tasks.length, longOverdue.length);
  if (notices.length) lines.push('', ...notices);
  return lines.join('\n');
}

function progressLine(entry: GoalContextSnapshot['progress'][number]) {
  return `[${entry.progressId}] ${entry.recordedAt} ${entry.summary}${entry.content ? `：${entry.content}` : ''}`;
}

export function renderGoalContext(
  context: GoalContext,
  options: { now?: number; timezone?: string } = {},
): string {
  const snapshot = goalContextSnapshot(context);
  return [
    [
      `goalId：${snapshot.goalId}`,
      `目标版本 revision：${snapshot.revision}`,
      ...Object.entries(snapshot.definition).map(([key, value]) =>
        definitionLine(key as keyof typeof definitionLabels, value),
      ),
    ].join('\n'),
    ['规则：', ...(snapshot.rules.length ? list(snapshot.rules) : ['（无）'])].join('\n'),
    ['完成条件：', ...(snapshot.doneWhen.length ? list(snapshot.doneWhen) : ['（无）'])].join('\n'),
    renderTasks(snapshot.tasks, options.now ?? Date.now(), options.timezone ?? hostTimezone()),
    [
      '最近进展：',
      ...(snapshot.progress.length
        ? snapshot.progress.map((entry) => `- ${progressLine(entry)}`)
        : ['（无）']),
    ].join('\n'),
  ].join('\n\n');
}

/** Ordered edits preserve unchanged items, including after insertion, deletion or reordering. */
function listChanges(current: readonly string[], previous: readonly string[]): string[] {
  if (
    current.length === previous.length &&
    current.every((item, index) => item === previous[index])
  )
    return [];
  if (!current.length) return previous.length ? ['清空'] : [];
  const costs = Array.from(
    { length: previous.length + 1 },
    () => new Uint32Array(current.length + 1),
  );
  for (let i = previous.length; i >= 0; i--)
    for (let j = current.length; j >= 0; j--)
      costs[i]![j] =
        i === previous.length
          ? current.length - j
          : j === current.length
            ? previous.length - i
            : previous[i] === current[j]
              ? costs[i + 1]![j + 1]!
              : 1 + Math.min(costs[i + 1]![j + 1]!, costs[i + 1]![j]!, costs[i]![j + 1]!);
  const changes: string[] = [];
  let i = 0;
  let j = 0;
  while (i < previous.length || j < current.length) {
    if (i < previous.length && j < current.length && previous[i] === current[j]) {
      i++;
      j++;
    } else if (
      i < previous.length &&
      j < current.length &&
      costs[i]![j] === costs[i + 1]![j + 1]! + 1
    ) {
      changes.push(`替换第 ${j + 1} 项：${current[j]}`);
      i++;
      j++;
    } else if (i < previous.length && costs[i]![j] === costs[i + 1]![j]! + 1) {
      changes.push(`删除第 ${j + 1} 项：${previous[i]}`);
      i++;
    } else {
      changes.push(`插入第 ${j + 1} 项：${current[j]}`);
      j++;
    }
  }
  return changes;
}

/** Send only changed fields/items; rolling the recent-progress window is not a deletion. */
export function renderGoalChanges(
  current: GoalContextSnapshot,
  previous: GoalContextSnapshot,
  timezone: string = hostTimezone(),
): string {
  const changes: string[] = [];
  for (const key of Object.keys(definitionLabels) as (keyof typeof definitionLabels)[])
    if (current.definition[key] !== previous.definition[key])
      changes.push(`设置${definitionLine(key, current.definition[key])}`);
  for (const [key, label] of [
    ['rules', '规则'],
    ['doneWhen', '完成条件'],
  ] as const) {
    const updates = listChanges(current[key], previous[key]);
    if (updates.length) changes.push(`${label}：\n${updates.join('\n')}`);
  }
  if (changes.length)
    changes.splice(
      0,
      changes.length,
      `目标定义变化（revision=${previous.revision}→${current.revision}）：\n${changes.join('\n\n')}`,
    );
  const priorTasks = new Map(previous.tasks.map((task) => [task.taskId, task]));
  const taskChanges: string[] = [];
  for (const task of current.tasks) {
    const prior = priorTasks.get(task.taskId);
    if (!prior) taskChanges.push(deltaTaskLines(task, '新增', timezone).join('\n'));
    else {
      const fields: string[] = [];
      if (task.state !== prior.state) fields.push(`状态：${task.state ?? 'open'}`);
      if (JSON.stringify(task.confirmation ?? null) !== JSON.stringify(prior.confirmation ?? null))
        fields.push(`待确认材料：${JSON.stringify(task.confirmation ?? null)}`);
      if (task.title !== prior.title) fields.push(`标题：${task.title}`);
      if ((task.worker ?? 'agent') !== (prior.worker ?? 'agent'))
        fields.push(`驱动：${workerLabel(task.worker)}`);
      if (task.description !== prior.description)
        fields.push(`描述：${task.description || '（无）'}`);
      if ((task.checkAt ?? null) !== (prior.checkAt ?? null))
        fields.push(`警戒：${task.checkAt ? formatTaskTime(task.checkAt, timezone) : '（无）'}`);
      if ((task.dueAt ?? null) !== (prior.dueAt ?? null))
        fields.push(`死线：${task.dueAt ? formatTaskTime(task.dueAt, timezone) : '（无）'}`);
      const criteria = listChanges(task.doneWhen, prior.doneWhen);
      if (criteria.length) fields.push(`完成条件：\n${criteria.join('\n')}`);
      const added = task.blockedBy.filter((id) => !prior.blockedBy.includes(id));
      const removed = prior.blockedBy.filter((id) => !task.blockedBy.includes(id));
      const blockers: string[] = [];
      if (added.length) blockers.push(`新增阻塞任务：${added.join('、')}`);
      if (removed.length) blockers.push(`解除阻塞任务：${removed.join('、')}`);
      if (fields.length)
        taskChanges.push(
          `更新 [${task.taskId}]（revision=${prior.revision}→${task.revision}）：\n${fields.join('\n')}`,
        );
      if (blockers.length)
        taskChanges.push(
          `阻塞关系 [${task.taskId}]（按集合增减核对，不受任务自身 revision 限制）：\n${blockers.join('\n')}`,
        );
    }
  }
  const currentTaskIds = new Set(current.tasks.map((task) => task.taskId));
  for (const task of previous.tasks)
    if (!currentTaskIds.has(task.taskId)) taskChanges.push(`移出 [${task.taskId}]`);
  if (taskChanges.length) changes.push(`未完成任务变化：\n${taskChanges.join('\n')}`);

  const priorProgress = new Map(previous.progress.map((entry) => [entry.progressId, entry]));
  const progressChanges: string[] = [];
  for (const entry of current.progress) {
    const prior = priorProgress.get(entry.progressId);
    if (!prior) progressChanges.push(`新增 ${progressLine(entry)}`);
    else if (
      entry.recordedAt !== prior.recordedAt ||
      entry.summary !== prior.summary ||
      entry.content !== prior.content
    )
      progressChanges.push(`更新 ${progressLine(entry)}`);
  }
  if (progressChanges.length) changes.push(`最近进展变化：\n${progressChanges.join('\n')}`);
  return changes.join('\n\n');
}
