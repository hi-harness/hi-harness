import type { ChatSnapshot } from '@hi-harness/contracts';
import type { MessageKey } from '../../i18n/locale-messages.js';
import { t } from '../../i18n/locale.js';
import { skillName } from '../diagnostics/tool-diagnostics.js';
import { stepKind } from './sidechat-run-steps.js';

const kindLabels = {
  command: 'desktop.chat.runCommand',
  read: 'desktop.chat.readFile',
  edit: 'desktop.chat.editFiles',
  search: 'desktop.sidechats.searchFiles',
  web: 'desktop.chat.searchWeb',
  other: 'desktop.sidechats.action',
} as const;

const toolLabels = new Map<string, MessageKey>([
  ['request_output', 'desktop.timeline.reply'],
  ['goals_create', 'desktop.chat.createGoal'],
  ['goals_prepare_followup', 'desktop.chat.planFollowup'],
  ['goals_confirm_followup', 'desktop.chat.startFollowup'],
  ['goals_publish_update', 'desktop.chat.publishActivity'],
  ['goals_list', 'desktop.chat.viewGoals'],
  ['goals_get', 'desktop.chat.viewGoalDetails'],
  ['goals_edit', 'desktop.chat.updateGoal'],
  ['goals_advance', 'desktop.chat.scheduleGoal'],
  ['goals_notify', 'desktop.chat.notifyGoal'],
  ['goals_append_progress', 'desktop.chat.recordProgress'],
  ['goals_publish_progress', 'desktop.chat.publishReport'],
  ['goals_list_progress', 'desktop.chat.viewProgress'],
  ['tasks_create', 'desktop.chat.addTodo'],
  ['tasks_list', 'desktop.chat.viewTodos'],
  ['tasks_get', 'desktop.chat.todoDetail'],
  ['tasks_edit', 'desktop.chat.updateTodo'],
  ['tasks_delete', 'desktop.chat.deleteTodo'],
  ['events_search', 'desktop.chat.findMessage'],
  ['skill', 'desktop.chat.readSkill'],
  ['read', 'desktop.chat.readFile'],
  ['write', 'desktop.chat.saveFile'],
  ['edit', 'desktop.chat.editFiles'],
  ['fileChange', 'desktop.chat.editFiles'],
  ['apply_patch', 'desktop.chat.editFiles'],
  ['bash', 'desktop.chat.runCommand'],
  ['exec', 'desktop.chat.runCommand'],
  ['exec_command', 'desktop.chat.runCommand'],
  ['commandExecution', 'desktop.chat.runCommand'],
  ['webSearch', 'desktop.chat.searchWeb'],
  ['web_search', 'desktop.chat.searchMaterials'],
  ['web_fetch', 'desktop.chat.readWebPage'],
]);

export function runToolLabel(name: string, input?: string) {
  const skill = skillName(name, input);
  if (skill) return t('desktop.chat.readNamedSkill', { skill });
  const key = toolLabels.get(name);
  if (key) return t(key);
  return t(kindLabels[stepKind(name)]);
}

export function currentRunProgress(
  events: ChatSnapshot['events'] | undefined,
  runId: string | undefined,
) {
  let sequence: number | undefined;
  let retrying = false;
  let ended = false;
  for (const row of events ?? []) {
    if (row.runId !== runId) continue;
    const event = row.event;
    sequence = event.sequence;
    if (event.type === 'retrying') retrying = event.active;
    if (event.type === 'started' || event.type === 'terminal') {
      ended = event.type === 'terminal';
      retrying = false;
    }
  }
  return { sequence, retrying, ended };
}

/** Coarse, evidence-based stages shared by every runtime; not a guess at the number of tool calls. */
export const runPhaseOrder = ['understanding', 'working', 'replying'] as const;
export type RunPhase = (typeof runPhaseOrder)[number];

export type RunPhaseProgress = {
  phase: RunPhase;
  retrying: boolean;
};

const replyTools = new Set(['request_output', 'get_output_result']);

function isReplyTool(name: string) {
  return replyTools.has(name.split('__').at(-1) ?? name);
}

// Derive position from observed events only. A runtime may issue any number of tool calls,
// so completed actions are reported separately from the three lifecycle phases.
export function currentRunPhase(
  events: ChatSnapshot['events'] | undefined,
  runId: string | undefined,
  totalToolCalls = 0,
): RunPhaseProgress {
  // The event snapshot is bounded. Cumulative run metadata can still prove work happened
  // after the original tool events have rolled out of the window.
  const sawCumulativeWork = totalToolCalls > 0;
  let phase: RunPhase = sawCumulativeWork ? 'working' : 'understanding';
  let retrying = false;
  let sawWork = sawCumulativeWork;
  const pending = new Set<string>();
  for (const row of events ?? []) {
    if (row.runId !== runId) continue;
    const event = row.event;
    if (event.type === 'retrying') {
      retrying = event.active;
      continue;
    }
    if (event.type === 'started') {
      retrying = false;
      continue;
    }
    if (event.type === 'tool_started') {
      if (isReplyTool(event.name)) {
        phase = 'replying';
      } else {
        sawWork = true;
        pending.add(event.callId);
        phase = 'working';
      }
      continue;
    }
    if (event.type === 'tool_completed') {
      if (isReplyTool(event.name)) {
        phase = 'replying';
      } else {
        sawWork = true;
        pending.delete(event.callId);
        if (phase === 'understanding') phase = 'working';
      }
      continue;
    }
    // Commentary used to introduce work is not the final response. Response text only
    // starts the last phase after work exists and no ordinary tool is still running.
    if (event.type === 'text' && event.text.trim() && sawWork && pending.size === 0)
      phase = 'replying';
  }
  return { phase, retrying };
}
