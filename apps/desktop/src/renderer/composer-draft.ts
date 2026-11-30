import type { PreparedSessionReference } from '@hh/contracts';
import type { Attachment } from './attachments.js';

export type ComposerDraft = {
  text: string;
  attachments: Attachment[];
  references: PreparedSessionReference[];
};

export const emptyComposerDraft: ComposerDraft = { text: '', attachments: [], references: [] };

export function appendDraftText(current: string, addition: string) {
  if (!addition) return current;
  return current.trim() ? current + '\n\n' + addition : addition;
}

export class ConversationDrafts {
  private entries = new Map<string, ComposerDraft>();
  private listeners = new Set<() => void>();

  get(id: string) {
    return this.entries.get(id) ?? emptyComposerDraft;
  }

  set(id: string, draft: ComposerDraft) {
    if (draft.text || draft.attachments.length || draft.references.length) {
      this.entries.set(id, draft);
    } else if (!this.entries.delete(id)) return;
    for (const notify of this.listeners) notify();
  }

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };
}
