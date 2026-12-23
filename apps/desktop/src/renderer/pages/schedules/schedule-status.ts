import { en, zhCN } from '../../i18n/locale-messages.js';
import type { Schedule } from '@hi-harness/contracts';

export function scheduleDisplayState(schedule: Pick<Schedule, 'state' | 'rule' | 'lastFiredAt'>) {
  if (schedule.state === 'completed' && schedule.rule.kind === 'once') {
    // An edited recurring schedule can retain a receipt from its previous rule.
    if (!schedule.lastFiredAt || Date.parse(schedule.lastFiredAt) !== Date.parse(schedule.rule.at))
      return 'missed';
  }
  return schedule.state;
}

// Default goal schedules embed runtime instructions and local paths after a localized heading.
// Keep this presentation hint separate from the instruction passed back to the scheduler.
export function defaultScheduleLabel(instruction: string) {
  if (
    !instruction.includes('<default-scheduler-task>') ||
    !instruction.includes('</default-scheduler-task>')
  )
    return;
  switch (instruction.split('\n', 1)[0]?.trim()) {
    case zhCN['settings.schedules.qualityHeading']:
    case en['settings.schedules.qualityHeading']:
      return 'settings.schedules.checkQuality';
    case zhCN['settings.schedules.reviewHeading']:
    case en['settings.schedules.reviewHeading']:
      return 'settings.schedules.dailyReview';
    case zhCN['settings.schedules.checkinHeading']:
    case en['settings.schedules.checkinHeading']:
      return 'settings.schedules.checkEvents';
  }
}
