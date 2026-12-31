import type { Goal } from '@hi-harness/contracts';

export const activeGoalLimit = 16;
const characterLimit = 4096;
const omitted =
  'Additional active Goals omitted. Search or page through goals_list before inferring that a Goal is missing.';

export function activeGoalText(goals: readonly Pick<Goal, 'goalId' | 'title' | 'description'>[]) {
  if (!goals.length) return 'No active Goals.';
  const lines: string[] = [];
  let remaining = characterLimit - omitted.length;
  for (const goal of goals.slice(0, activeGoalLimit)) {
    // A partial identifier cannot be used with goals_get.
    if (goal.goalId.length > remaining || /[\s<>]/.test(goal.goalId)) break;
    // Two UTF-16 units per code point, plus a lookahead. Bound work for custom compilers too.
    const points = Array.from(
      [goal.title.slice(0, 402), goal.description.slice(0, 402)].join(' — '),
    );
    const clipped = points.length > 200;
    const summary = points.slice(0, 200).join('').replace(/\s+/gu, ' ').replaceAll('<', '&lt;');
    const line = `- ${goal.goalId}: ${summary}${clipped ? '… (truncated)' : ''}`;
    if (line.length + 1 > remaining) break;
    lines.push(line);
    remaining -= line.length + 1;
  }
  if (lines.length < goals.length) lines.push(omitted);
  return lines.join('\n');
}
