import { t } from '../../i18n/locale.js';
import type { Task } from '@hh/contracts';

export const taskStatusOrder = ['awaiting_confirmation', 'open', 'done', 'closed'] as const;
export const taskStatusLabels: Record<Task['state'], string> = {
  awaiting_confirmation: t('desktop.task.awaiting'),
  open: t('desktop.task.todo'),
  in_progress: t('desktop.task.inProgress'),
  done: t('desktop.task.completed'),
  closed: t('desktop.task.closed'),
};

/** Started tasks remain visible in Pending until the product exposes a separate progress group. */
export function taskDisplayState(state: Task['state']) {
  return state === 'in_progress' ? 'open' : state;
}

export const taskFilters = [
  { id: 'needs_me', label: t('desktop.task.needsMe') },
  { id: 'human', label: t('desktop.task.mine') },
  { id: 'agent', label: t('desktop.task.assistant') },
  { id: 'all', label: t('desktop.task.all') },
] as const;
export type TaskFilter = (typeof taskFilters)[number]['id'];
export const itemTaskGroups = ['open', 'done', 'closed'] as const;

export function itemTaskGroup(state: Task['state']) {
  return state === 'in_progress' || state === 'awaiting_confirmation' ? 'open' : state;
}

export function matchesTaskFilter(task: Pick<Task, 'worker' | 'state'>, filter: TaskFilter) {
  if (filter === 'needs_me') {
    return (
      task.state === 'awaiting_confirmation' ||
      (task.worker === 'human' && (task.state === 'open' || task.state === 'in_progress'))
    );
  }
  return filter === 'all' || task.worker === filter;
}
