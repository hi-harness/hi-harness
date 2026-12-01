import { ApplicationError, type RequestContext } from '@hh/contracts';
import { createLogger } from '@hh/observability';
import { createPromptService } from '@hh/prompts';
import type { SchedulerService } from '@hh/scheduler';

type GoalScope = { goalId: string; workspace: string };

export function dataQualityScope(conversationId: string, goal?: GoalScope): string {
  return goal
    ? `Goal ${goal.goalId} · 会话 ${conversationId}\n工作目录：${goal.workspace}`
    : `主聊会话 ${conversationId}。检查主聊待办和重复 Goal；各 Goal 的定义和待办由所属会话巡查。`;
}

const prompts = createPromptService();
const log = createLogger('data-quality-schedule');

/** Match only instructions shipped by hi harness, including the original Main-only scope. */
export async function isDefaultDataQualityInstruction(
  instruction: string,
  conversationId: string,
  goal?: GoalScope,
): Promise<boolean> {
  const scope = dataQualityScope(conversationId, goal);
  const previousScope = goal
    ? scope
    : `主聊会话 ${conversationId}。只查主聊待办，Goal 内事项由对应 Goal 巡查。`;
  const candidates = [
    { version: '1.1.0', scope },
    { version: '1.0.0', scope: previousScope },
  ];
  if (!goal) candidates.push({ version: '1.1.0', scope: previousScope });
  for (const candidate of candidates) {
    const prompt = await prompts.render({
      id: 'schedule.data-quality',
      version: candidate.version,
      variables: { scope: candidate.scope },
    });
    if (instruction === prompt.text.trim()) return true;
  }
  return false;
}

/** Called only for registered defaults. The scheduler preserves pending deliveries and timing. */
export async function migrateDataQualitySchedule(
  scheduler: SchedulerService,
  context: RequestContext,
  scheduleId: string,
  goal?: GoalScope,
): Promise<void> {
  try {
    const plan = await scheduler.get(context, scheduleId);
    if (plan.source.goalId !== goal?.goalId || (plan.state !== 'active' && plan.state !== 'paused'))
      return;
    const variables = { scope: dataQualityScope(plan.source.conversationId, goal) };
    const id = 'schedule.data-quality';
    const next = await prompts.render({ id, version: '1.1.0', variables });
    if (plan.instruction === next.text.trim()) return;
    if (
      !(await isDefaultDataQualityInstruction(plan.instruction, plan.source.conversationId, goal))
    )
      return;
    await scheduler.update(context, scheduleId, plan.version, { instruction: next.text.trim() });
  } catch (error) {
    if (
      error instanceof ApplicationError &&
      (error.code === 'not_found' || error.code === 'conflict')
    )
      return;
    log.warn('migration_skipped', { errorType: error instanceof Error ? error.name : 'Unknown' });
  }
}
