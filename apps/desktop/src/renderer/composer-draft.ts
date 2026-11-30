import type { PreparedSessionReference } from '@hh/contracts';
import type { Attachment } from './attachments.js';

export type Prefill = { text: string; contextText?: string; submitId?: string };
export const emptyPrefills: readonly Prefill[] = [];
type PendingPrefill = Prefill & { goalId: string | null };

export function updatePendingPrefills(
  pending: PendingPrefill[],
  action: PendingPrefill | { consumed: readonly Prefill[] },
): PendingPrefill[] {
  if ('consumed' in action) return pending.filter((item) => !action.consumed.includes(item));
  return action.text ? [...pending, action] : pending;
}

export type ComposerDraft = {
  text: string;
  attachments: Attachment[];
  references: PreparedSessionReference[];
  contextText?: string | undefined;
  autoSubmitId?: string | undefined;
};
export const emptyComposerDraft: ComposerDraft = { text: '', attachments: [], references: [] };

export function hasComposerContent(draft: ComposerDraft) {
  return Boolean(draft.text || draft.attachments.length || draft.references.length);
}

export function appendDraftText(current: string | undefined, addition: string | undefined) {
  return [current, addition].filter(Boolean).join('\n\n');
}

export function appendUserDraftText(current: string, addition: string) {
  return current.trim() ? current + '\n\n' + addition : addition;
}

// Only a prefill that owns the entire composer can request an automatic send.
export function applyPrefill(
  draft: ComposerDraft,
  prefill: Prefill,
  editing: boolean,
): ComposerDraft {
  return {
    ...draft,
    text: appendDraftText(draft.text, prefill.text),
    contextText: appendDraftText(draft.contextText, prefill.contextText) || undefined,
    autoSubmitId: editing || hasComposerContent(draft) ? undefined : prefill.submitId,
  };
}
