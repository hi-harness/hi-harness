import messages from '../templates/ideas/messages.v1.md?raw';
import todos from '../templates/ideas/todos.v1.md?raw';
import inspection from '../templates/ideas/inspection.v1.md?raw';
import discover from '../templates/ideas/discover.v1.md?raw';
import meetings from '../templates/ideas/meetings.v1.1.md?raw';
import documents from '../templates/ideas/documents.v1.1.md?raw';
import approvals from '../templates/ideas/approvals.v1.md?raw';

/** Short user requests bundled by the desktop's Vite build. */
export const ideaPrompts = {
  meetings: meetings.trim(),
  documents: documents.trim(),
  approvals: approvals.trim(),
  messages: messages.trim(),
  todos: todos.trim(),
  inspection: inspection.trim(),
  discover: discover.trim(),
} as const;
