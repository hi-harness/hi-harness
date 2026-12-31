import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type { Skill } from '@hi-harness/skills';

// Leave room for the template and the catalog revision within 12,000 UTF-16 units.
const skillListChars = 11_000;

export function skillInventory(skills: Skill[]) {
  const grouped = new Map<string, Skill[]>();
  for (const skill of skills) {
    const parent = dirname(skill.directory);
    const group = grouped.get(parent) ?? [];
    group.push(skill);
    grouped.set(parent, group);
  }

  // Preserve a small catalog verbatim. Prefer shortening descriptions to losing names.
  function groupEntries(width: number) {
    const lines: string[] = [];
    let size = 0;
    let shown = 0;
    let abbreviated = false;
    for (const [parent, group] of grouped) {
      let first = true;
      for (const skill of group) {
        const prefix = first ? `${lines.length ? '\n' : ''}Directory: ${parent}\n` : '';
        let text = skill.description;
        if (text.length > width) {
          text = width ? text.slice(0, width - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : '';
          abbreviated = true;
        }
        const line = `${prefix}- ${skill.name}${text ? ': ' + text : ''} (version ${skill.contentHash.slice(0, 12)})`;
        if (size + line.length + 1 > skillListChars) break;
        first = false;
        size += line.length + 1;
        lines.push(line);
        shown++;
      }
    }
    return { lines, shown, abbreviated };
  }
  let entries = groupEntries(skillListChars);
  for (const width of [240, 72, 0]) {
    if (entries.shown === skills.length) break;
    entries = groupEntries(width);
  }
  const { shown, lines, abbreviated } = entries;
  if (shown === skills.length && !abbreviated) return lines.join('\n');

  // A change to a hidden entry must still invalidate the resumable session snapshot.
  const revision = createHash('sha256');
  for (const skill of skills) revision.update(JSON.stringify([skill.directory, skill.contentHash]));
  const header = `Compact catalog ${revision.digest('hex').slice(0, 12)}. Showing ${shown} of ${skills.length} enabled skills with abbreviated entries.`;
  return [header, ...lines].join('\n');
}
