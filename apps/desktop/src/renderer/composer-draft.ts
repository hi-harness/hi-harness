import type { PreparedSessionReference } from '@hh/contracts';
import type { Attachment } from './attachments.js';

export type ComposerDraft = {
  text: string;
  attachments: Attachment[];
  references: PreparedSessionReference[];
  contextText?: string | undefined;
};

export const emptyComposerDraft: ComposerDraft = { text: '', attachments: [], references: [] };

export function appendDraftText(current: string, addition: string) {
  if (!addition) return current;
  return current.trim() ? current + '\n\n' + addition : addition;
}

export type DraftPrefill = { text: string; contextText?: string | undefined; replace?: boolean };

export function hasVisibleDraft(draft: ComposerDraft) {
  return Boolean(draft.text.trim() || draft.attachments.length || draft.references.length);
}

export function applyPrefill(draft: ComposerDraft, prefill: DraftPrefill): ComposerDraft {
  const keepContext = !prefill.replace && hasVisibleDraft(draft);
  return {
    ...draft,
    text: prefill.replace ? prefill.text : appendDraftText(draft.text, prefill.text),
    contextText: keepContext
      ? appendDraftText(draft.contextText ?? '', prefill.contextText ?? '') || undefined
      : prefill.contextText,
    references: prefill.replace ? [] : draft.references,
  };
}

export class ConversationDrafts {
  private entries = new Map<string, ComposerDraft>();
  private listeners = new Set<() => void>();

  get(id: string) {
    return this.entries.get(id) ?? emptyComposerDraft;
  }

  hasDraftOutside(id: string) {
    for (const key of this.entries.keys()) if (key !== id) return true;
    return false;
  }

  set(id: string, draft: ComposerDraft) {
    if (draft.text || draft.contextText || draft.attachments.length || draft.references.length) {
      this.entries.set(id, draft);
    } else if (!this.entries.delete(id)) return;
    for (const notify of this.listeners) notify();
  }

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };
}
