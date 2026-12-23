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
  ['pwsh', 'desktop.chat.runPowerShell'],
  ['powershell', 'desktop.chat.runPowerShell'],
  ['read_image', 'desktop.chat.viewImage'],
]);

const browserActions = new Map<string, MessageKey>([
  ['open', 'desktop.chat.openWebPage'],
  ['navigate', 'desktop.chat.openWebPage'],
  ['goto', 'desktop.chat.openWebPage'],
  ['visit', 'desktop.chat.openWebPage'],
]);
const fileDetailLabels = new Set<MessageKey>([
  'desktop.chat.readFile',
  'desktop.chat.editFiles',
  'desktop.chat.saveFile',
  'desktop.chat.viewImage',
]);
const pathFields = ['file_path', 'filePath', 'path', 'target_file', 'filename'];

function toolBaseName(name: string) {
  return name.split('__').at(-1) ?? name;
}

function browserToolLabel(name: string) {
  const parts = name.toLowerCase().split('__');
  if (parts.length < 3) return;
  if (!/^(browser|chrome|chromium|edge|playwright|puppeteer)$/.test(parts.at(-2)!)) return;
  return browserActions.get(parts.at(-1)!);
}

function compact(value: string, max = 80) {
  const line = value.trim().replace(/\s+/g, ' ');
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

function inputRecord(input?: string): Record<string, unknown> | undefined {
  if (!input?.trim().startsWith('{')) return;
  try {
    const value: unknown = JSON.parse(input);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    // A bounded snapshot may contain truncated JSON.
    return undefined;
  }
}

function fileName(value: string) {
  return compact(value.split(/[\\/]/).filter(Boolean).at(-1) ?? value);
}

// Only use short, explicitly descriptive metadata from the input in the one-line label.
function stepDetail(key: MessageKey | undefined, input?: string) {
  const fields = inputRecord(input);
  if (!fields) return;
  if (typeof fields.description === 'string' && fields.description.trim())
    return compact(fields.description);
  if (!key || !fileDetailLabels.has(key)) return;
  for (const field of pathFields) {
    const value = fields[field];
    if (typeof value === 'string' && value.trim()) return fileName(value);
  }
}

export function runToolLabel(name: string, input?: string) {
  const base = toolBaseName(name);
  const skill = skillName(base, input);
  if (skill) return t('desktop.chat.readNamedSkill', { skill });
  const key = toolLabels.get(name) ?? toolLabels.get(base) ?? browserToolLabel(name);
  const label = t(key ?? kindLabels[stepKind(name)]);
  const detail = stepDetail(key, input);
  return detail ? `${label} · ${detail}` : label;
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
