import { t } from '../../i18n/locale.js';

/**
 * 任务的相对时间提示。列表里只给「还有多久 / 逾期多久」，精确时刻留给编辑表单。
 */
const hourMs = 3_600_000;
const dayMs = 86_400_000;

function relative(iso: string, now: number, kind: 'deadline' | 'reminder'): string {
  const at = new Date(iso);
  const delta = at.getTime() - now;
  if (delta <= 0) {
    const days = Math.floor(-delta / dayMs);
    return days >= 1
      ? t('desktop.task.overdueDays', { count: days })
      : t('desktop.task.overdueHours', { count: Math.max(1, Math.floor(-delta / hourMs)) });
  }
  const today = new Date(now);
  const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  if (
    at.getFullYear() === today.getFullYear() &&
    at.getMonth() === today.getMonth() &&
    at.getDate() === today.getDate()
  )
    return t(kind === 'deadline' ? 'desktop.task.dueToday' : 'desktop.task.reminderToday', {
      time: clock,
    });
  if (delta < dayMs)
    return t(kind === 'deadline' ? 'desktop.task.dueHours' : 'desktop.task.reminderHours', {
      count: Math.floor(delta / hourMs),
    });
  return t(kind === 'deadline' ? 'desktop.task.dueDays' : 'desktop.task.reminderDays', {
    count: Math.floor(delta / dayMs),
  });
}

/** 死线优先；没有死线时只提示警戒线，两者都没有返回 null。 */
export function taskDueLabel(
  task: { checkAt: string | null; dueAt: string | null },
  now = Date.now(),
): string | null {
  if (task.dueAt) return relative(task.dueAt, now, 'deadline');
  if (!task.checkAt) return null;
  if (Date.parse(task.checkAt) <= now) return t('desktop.task.reminderReached');
  return relative(task.checkAt, now, 'reminder');
}

export type TaskUrgencyTone = 'blue' | 'green' | 'orange' | 'red';

/**
 * 列表用小灯而不是文字表达时间：蓝＝无时间约束或更远，绿＝3 日内，
 * 橙＝今天或已到警戒，红＝已逾期。文字只留在 title/aria 里。
 */
export function taskUrgency(
  task: { checkAt: string | null; dueAt: string | null },
  now = Date.now(),
): { tone: TaskUrgencyTone; label: string } {
  const label = taskDueLabel(task, now) ?? '';
  const due = task.dueAt === null ? null : Date.parse(task.dueAt);
  const check = task.checkAt === null ? null : Date.parse(task.checkAt);
  if (due !== null && due <= now) return { tone: 'red', label };
  const today = new Date(now);
  const isToday = [due, check].some((at) => {
    if (at === null) return false;
    const date = new Date(at);
    return (
      date.getFullYear() === today.getFullYear() &&
      date.getMonth() === today.getMonth() &&
      date.getDate() === today.getDate()
    );
  });
  if (isToday || (check !== null && check <= now)) return { tone: 'orange', label };
  const next = [due, check].filter((at): at is number => at !== null).sort((a, b) => a - b)[0];
  if (next === undefined) return { tone: 'blue', label: '' };
  return { tone: next - now <= 3 * 86_400_000 ? 'green' : 'blue', label };
}
