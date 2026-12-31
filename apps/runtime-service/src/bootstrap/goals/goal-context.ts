import { observePreparation } from '@hi-harness/observability';
import { ApplicationError, type Task } from '@hi-harness/contracts';
import { activeGoalLimit, mainGoalDueLimit } from '@hi-harness/context';
import type { ConversationContextPort } from '@hi-harness/conversations';
import type { SqliteStorageHandle } from '@hi-harness/storage';

/** Read Goal state at compilation; the conversation queue freezes the resulting request. */
export function withGoalContext(
  storage: Pick<SqliteStorageHandle, 'goals' | 'tasks' | 'goalProgress'>,
  compiler: ConversationContextPort,
): ConversationContextPort {
  return {
    supportsIncrementalHistory: compiler.supportsIncrementalHistory === true,
    async compile(context, input) {
      const sourceGoalIds = new Set(
        [input.trigger, ...input.messages]
          .filter((message) => message.sourceRef?.startsWith('goal:'))
          .map((message) => message.sourceRef!.split(':')[1]!)
          .filter(Boolean),
      );
      const readSourceGoals = async () => {
        const goals = await Promise.all(
          [...sourceGoalIds].map((id) => storage.goals.get(context.scope, id)),
        );
        return goals.flatMap((goal) =>
          goal?.ownerPrincipalId === context.principalId
            ? [{ goalId: goal.goalId, title: goal.title }]
            : [],
        );
      };
      if (input.conversation.purpose !== 'goal') {
        const sourceGoalId = input.trigger.sourceRef?.startsWith('goal:')
          ? input.trigger.sourceRef.split(':')[1]
          : undefined;
        const readActiveGoals = () =>
          observePreparation('context.list_active_goals', () =>
            storage.goals.activeOverview(context.scope, context.principalId, {
              text: input.trigger.text,
              ...(sourceGoalId ? { sourceGoalId } : {}),
              // One extra row signals overflow without counting or paging through the catalog.
              limit: activeGoalLimit + 1,
            }),
          );
        const readAll = async (
          query: { conversationId: string } | { worker: 'human'; conversationOwnedOnly: true },
        ) => {
          const items: Task[] = [];
          let next: string | undefined;
          do {
            const page = await storage.tasks.listAll(context.scope, {
              ...query,
              unfinished: true,
              limit: 100,
              ...(next ? { cursor: next } : {}),
            });
            items.push(...page.items);
            next = page.nextCursor;
          } while (next);
          return items;
        };
        const [activeGoals, goalDue, sourceGoals, own, human] = await Promise.all([
          readActiveGoals(),
          observePreparation('context.list_due_goal_tasks', () =>
            storage.tasks.dueGoals(
              context.scope,
              context.principalId,
              new Date().toISOString(),
              mainGoalDueLimit,
            ),
          ),
          readSourceGoals(),
          observePreparation('context.list_own_tasks', () =>
            readAll({ conversationId: input.conversation.conversationId }),
          ),
          observePreparation('context.list_human_tasks', () =>
            readAll({ worker: 'human', conversationOwnedOnly: true }),
          ),
        ]);
        const taskBoard = {
          own,
          human,
          goalDue,
        };
        return compiler.compile(context, { ...input, sourceGoals, activeGoals, taskBoard });
      }
      const goalId = input.conversation.goalId!;
      const goal = await storage.goals.get(context.scope, goalId);
      if (!goal || goal.ownerPrincipalId !== context.principalId)
        throw new ApplicationError('not_found', 'Goal not found');
      const [tasks, progress, sourceGoals] = await Promise.all([
        observePreparation('context.list_goal_tasks', async () => {
          const tasks: Task[] = [];
          let cursor: string | undefined;
          do {
            const page = await storage.tasks.list(context.scope, goalId, {
              limit: 100,
              ...(cursor ? { cursor } : {}),
            });
            tasks.push(
              ...page.items.filter((task) => task.state !== 'done' && task.state !== 'closed'),
            );
            cursor = page.nextCursor;
          } while (cursor);
          return tasks;
        }),
        observePreparation('context.read_goal_progress', () =>
          storage.goalProgress.list(context.scope, { type: 'goal', id: goalId }, { limit: 5 }),
        ),
        readSourceGoals(),
      ]);
      return compiler.compile(context, {
        ...input,
        sourceGoals,
        goalContext: { goal, tasks, progress: progress.items },
      });
    },
  };
}
