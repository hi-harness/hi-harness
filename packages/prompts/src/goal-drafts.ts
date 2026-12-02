import continueTemplate from '../templates/goal/draft-continue.v1.md?raw';
import createTemplate from '../templates/goal/draft-create.v1.md?raw';
import editTemplate from '../templates/goal/draft-edit.v1.md?raw';
import attentionTemplate from '../templates/goal/draft-attention.v1.2.md?raw';

function renderDraft(template: string, fields: Record<string, string>): string {
  return template
    .trim()
    .replace(
      /\{\{(title|description|goalId|note|event)\}\}/g,
      (token, field: string) => fields[field] ?? token,
    );
}

export function createGoalDraft(title: string, description: string): string {
  return renderDraft(createTemplate, { title, description });
}

export function editGoalDraft(goal: {
  goalId: string;
  title: string;
  description: string;
}): string {
  return renderDraft(editTemplate, goal);
}

export function continueGoalDraft(goal: {
  goalId: string;
  title: string;
  description: string;
}): string {
  return renderDraft(continueTemplate, goal);
}

export function goalAttentionMessage(
  goal: { goalId: string; title: string },
  eventId: string,
  note: string,
): { text: string; displayText: string } {
  const displayText = renderDraft(attentionTemplate, {
    title: goal.title,
    note: note.trim() ? `我的补充：${note.trim()}\n\n` : '',
  });
  return {
    displayText,
    text: `${JSON.stringify({ goalId: goal.goalId, eventId })}\n\n${displayText}`,
  };
}
