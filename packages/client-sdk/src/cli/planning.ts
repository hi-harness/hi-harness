import { parseArgs } from 'node:util';
import type { Goal, Task } from '@hi-harness/contracts';
import type { GoalEditResult, TaskPatchInput } from '../chat.js';
import { GatewayClientError } from '../client.js';
import { clients, count, recordId, required, singleId, stringOption } from './common.js';
import { ask, confirm, interactive } from './prompt.js';

export const planningUsage = `  hh goal list [--limit N] [--cursor CURSOR]
  hh goal show GOAL_ID
  hh goal create --title TITLE --description TEXT [--rule TEXT]...
  hh goal pause|resume GOAL_ID [--revision N]
  hh goal progress GOAL_ID [--scope all|goal_only] [--limit N] [--cursor CURSOR]
  hh task list [--view needs_me|human|agent|all | --goal GOAL_ID] [--limit N] [--cursor CURSOR]
      Defaults to needs_me. Use --view all for all owners or --goal for a single Goal.
  hh task show TASK_ID
  hh task add --goal GOAL_ID --worker human|agent --title TITLE --description TEXT
  hh task edit TASK_ID [--title TITLE] [--description TEXT] [--worker human|agent] [--revision N]
  hh task done TASK_ID [--revision N]
  hh task confirm TASK_ID --decision approve|revise [--feedback TEXT] [--confirmation ID --revision N]`;

const pageOptions = { limit: stringOption, cursor: stringOption };
const textOptions = { title: stringOption, description: stringOption };
const taskOptions = { ...textOptions, worker: stringOption };
const revisionOption = { revision: stringOption };

function pageLimit(limit?: string) {
  return count(limit ?? '20', '--limit', 1, 100);
}

function revision(value?: string) {
  return value === undefined ? undefined : count(value, '--revision', 1, Number.MAX_SAFE_INTEGER);
}

function showLatest(record: Goal | Task) {
  const identity = 'taskId' in record ? { taskId: record.taskId } : { goalId: record.goalId };
  // Keep user-authored material out of script error logs.
  const latest = interactive()
    ? record
    : { ...identity, revision: record.revision, state: record.state };
  console.error('Latest record ' + JSON.stringify(latest));
}

async function save<T>(mutation: Promise<GoalEditResult<T>>, read?: () => Promise<Goal | Task>) {
  try {
    const result = await mutation;
    if (result.notificationUnconfirmed?.length || result.notificationWarnings?.length)
      console.error('Saved. Notification delivery was not confirmed.');
    return result;
  } catch (error) {
    if (read && error instanceof GatewayClientError && error.status === 409) {
      try {
        showLatest(await read());
      } catch (refreshError) {
        console.error(
          'Could not refresh the record',
          refreshError instanceof GatewayClientError ? refreshError.code : '',
        );
      }
    }
    throw error;
  }
}

function worker(value?: string) {
  if (value !== 'human' && value !== 'agent') throw new Error('Use --worker human or agent');
  return value;
}

async function goalCommand(command: string | undefined, args: string[]) {
  if (command === 'list') {
    const { values } = parseArgs({ args, options: pageOptions });
    return clients().chat.goals(values.cursor, pageLimit(values.limit));
  }
  if (command === 'progress') {
    const { values, positionals } = parseArgs({
      args,
      options: { ...pageOptions, scope: stringOption },
      allowPositionals: true,
    });
    // Goal-only timelines omit updates linked to a task in the same goal.
    const scope = values.scope ?? 'all';
    if (scope !== 'all' && scope !== 'goal_only') throw new Error('Expected --scope all|goal_only');
    return clients().chat.progress(
      singleId(positionals, 'GOAL_ID'),
      values.cursor,
      pageLimit(values.limit),
      scope,
    );
  }
  if (command === 'create') {
    const { values } = parseArgs({
      args,
      options: { ...textOptions, rule: { ...stringOption, multiple: true } },
    });
    return clients().chat.followGoal({
      title: required(values.title, '--title').trim(),
      description: required(values.description, '--description').trim(),
      rules: (values.rule ?? []).map((rule) => required(rule, '--rule').trim()),
    });
  }
  if (command === 'pause' || command === 'resume') {
    const { values, positionals } = parseArgs({
      args,
      options: revisionOption,
      allowPositionals: true,
    });
    const id = singleId(positionals, 'GOAL_ID');
    const { chat } = clients();
    const expectedRevision = revision(values.revision) ?? (await chat.goal(id)).revision;
    return save(
      chat.setGoalState(id, command === 'pause' ? 'paused' : 'active', expectedRevision),
      () => chat.goal(id),
    );
  }
  throw new Error('Unknown goal command. Run hh --help for usage.');
}

async function confirmTask(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      ...revisionOption,
      decision: stringOption,
      feedback: stringOption,
      confirmation: stringOption,
    },
    allowPositionals: true,
  });
  const id = singleId(positionals, 'TASK_ID');
  const decision = values.decision;
  if (decision !== 'approve' && decision !== 'revise')
    throw new Error('Use --decision approve or revise');
  const prompt = interactive();
  const seenRevision = revision(values.revision);
  const seenId = values.confirmation;
  const reviewInTerminal = prompt && seenId === undefined && seenRevision === undefined;
  if (!reviewInTerminal && (!seenId || seenRevision === undefined))
    throw new Error('Pass both --confirmation ID and --revision N from hh task show');
  const { chat } = clients();
  const task = await chat.task(id);
  const request = task.confirmation;
  if (task.state !== 'awaiting_confirmation' || !request)
    throw new Error('The task has no pending confirmation');
  if (!reviewInTerminal && (seenRevision !== task.revision || seenId !== request.confirmationId)) {
    showLatest(task);
    throw new Error('Confirmation changed. Review hh task show before replying.');
  }

  if (prompt)
    console.error(
      JSON.stringify({ title: task.title, revision: task.revision, ...request }, null, 2),
    );
  let feedback = values.feedback?.trim() ?? '';
  if (!feedback && (decision === 'revise' || request.inputPrompt)) {
    if (prompt) feedback = (await ask('Feedback')).trim();
    required(feedback, '--feedback');
  }
  if (prompt && !(await confirm('Submit decision ' + decision + '?'))) throw new Error('Cancelled');
  // Pin the proposal displayed above, including while waiting for terminal input.
  return save(
    chat.confirmTask(id, {
      confirmationId: request.confirmationId,
      expectedRevision: task.revision,
      decision,
      feedback,
    }),
    () => chat.task(id),
  );
}

async function taskCommand(command: string | undefined, args: string[]) {
  if (command === 'list') {
    const { values } = parseArgs({
      args,
      options: { ...pageOptions, goal: stringOption, view: stringOption },
    });
    const limit = pageLimit(values.limit);
    if (values.goal !== undefined) {
      if (values.view !== undefined) throw new Error('Use either --goal or --view');
      const goalId = recordId(values.goal, '--goal');
      return { goalId, ...(await clients().chat.tasks(goalId, values.cursor, limit)) };
    }
    const view = values.view ?? 'needs_me';
    if (view !== 'needs_me' && view !== 'all' && view !== 'human' && view !== 'agent')
      throw new Error('Use --view needs_me, human, agent, or all');
    const page = await clients().chat.allTasks(values.cursor, limit, view);
    return {
      view,
      ...page,
      ...(view !== 'all' && !page.items.length && !values.cursor
        ? { hint: 'No tasks in this view. Run hh task list --view all to see all tasks.' }
        : {}),
    };
  }
  if (command === 'add') {
    const { values } = parseArgs({ args, options: { ...taskOptions, goal: stringOption } });
    return save(
      clients().chat.createTask(recordId(values.goal, '--goal'), {
        worker: worker(values.worker),
        title: required(values.title, '--title').trim(),
        description: required(values.description, '--description').trim(),
        doneWhen: [],
        dependsOn: [],
      }),
    );
  }
  if (command === 'edit') {
    const { values, positionals } = parseArgs({
      args,
      options: { ...taskOptions, ...revisionOption },
      allowPositionals: true,
    });
    const id = singleId(positionals, 'TASK_ID');
    const patch: TaskPatchInput = {};
    if (values.title !== undefined) patch.title = required(values.title, '--title').trim();
    if (values.description !== undefined)
      patch.description = required(values.description, '--description').trim();
    if (values.worker !== undefined) patch.worker = worker(values.worker);
    if (!Object.keys(patch).length) throw new Error('Specify --title, --description, or --worker');
    const { chat } = clients();
    const task = await chat.task(id);
    if (!task.goalId) throw new Error('Only goal tasks support editing details');
    return save(
      chat.updateTask(task.goalId, id, patch, revision(values.revision) ?? task.revision),
      () => chat.task(id),
    );
  }
  if (command === 'done') {
    const { values, positionals } = parseArgs({
      args,
      options: revisionOption,
      allowPositionals: true,
    });
    const id = singleId(positionals, 'TASK_ID');
    const { chat } = clients();
    const task = await chat.task(id);
    if (task.state === 'awaiting_confirmation')
      throw new Error('Use hh task confirm to reply to a proposal');
    if (task.worker !== 'human' || (task.state !== 'open' && task.state !== 'in_progress'))
      throw new Error('Only unfinished human tasks can be marked done');
    return save(chat.setTaskState(id, 'done', revision(values.revision) ?? task.revision), () =>
      chat.task(id),
    );
  }
  if (command === 'confirm') return confirmTask(args);
  throw new Error('Unknown task command. Run hh --help for usage.');
}

export async function planningCommand(
  group: 'goal' | 'task',
  command: string | undefined,
  args: string[],
) {
  if (command === 'show') {
    const { positionals } = parseArgs({ args, allowPositionals: true });
    const { chat } = clients();
    return group === 'goal'
      ? chat.goal(singleId(positionals, 'GOAL_ID'))
      : chat.task(singleId(positionals, 'TASK_ID'));
  }
  return group === 'goal' ? goalCommand(command, args) : taskCommand(command, args);
}
