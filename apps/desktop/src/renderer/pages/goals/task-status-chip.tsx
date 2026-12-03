import type { Task } from '@hh/contracts';
import { t } from '../../i18n/locale.js';
import { taskStatusLabels } from './task-status.js';

const taskStatusTones = {
  awaiting_confirmation: 'warning',
  open: 'warning',
  in_progress: 'accent',
  done: 'success',
  closed: 'default',
} satisfies Record<Task['state'], 'accent' | 'default' | 'success' | 'warning'>;

export function TaskStatusChip({
  state,
  waiting = false,
}: {
  state: Task['state'];
  waiting?: boolean;
}) {
  const tone = waiting ? 'warning' : taskStatusTones[state];
  const label = waiting ? t('desktop.goal.waitingDependencies') : taskStatusLabels[state];
  return (
    <span className={`chip chip--sm chip--soft chip--${tone}`}>
      <span className="chip__label">{label}</span>
    </span>
  );
}
