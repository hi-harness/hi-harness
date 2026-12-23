import {
  canQuoteMessage,
  visibleQuoteText,
  type ChatSnapshot,
  type MessageQuote,
  type MessageQuoteInput,
  type PreparedSessionReference,
} from '@hi-harness/contracts';
import type { Attachment } from './attachments.js';

export type DraftQuote = MessageQuote & { localId?: string; offset?: number | undefined };
export type ComposerDraft = {
  quotes?: DraftQuote[] | undefined;
  text: string;
  attachments: Attachment[];
  references: PreparedSessionReference[];
  contextText?: string | undefined;
  shortcut?: { text: string; guide: string } | undefined;
};

export const emptyComposerDraft: ComposerDraft = { text: '', attachments: [], references: [] };

export function createDraftQuote(
  chat: Pick<ChatSnapshot, 'messages' | 'status' | 'runId'>,
  input: MessageQuoteInput,
  offset?: number,
): DraftQuote | undefined {
  // Keep the Runtime's full source for length checks, even after it leaves the loaded page.
  const source = chat.messages.find((m) => m.id === input.messageId);
  if (!source || !canQuoteMessage(source, chat)) return;
  return {
    mode: input.mode,
    messageId: source.id,
    role: source.role,
    createdAt: source.createdAt,
    text: input.mode === 'selection' ? input.text : visibleQuoteText(source),
    localId: crypto.randomUUID(),
    offset,
  };
}

export function appendDraftText(current: string, addition: string) {
  if (!addition) return current;
  return current.trim() ? current + '\n\n' + addition : addition;
}

export type DraftPrefill = { text: string; contextText?: string | undefined; replace?: boolean };

export function hasVisibleDraft(draft: ComposerDraft) {
  return Boolean(
    draft.text.trim() ||
      draft.quotes?.length ||
      draft.attachments.length ||
      draft.references.length,
  );
}

export function applyPrefill(draft: ComposerDraft, prefill: DraftPrefill): ComposerDraft {
  const keepContext = !prefill.replace && hasVisibleDraft(draft);
  return {
    ...draft,
    ...(prefill.replace && draft.quotes ? { quotes: [] } : {}),
    text: prefill.replace ? prefill.text : appendDraftText(draft.text, prefill.text),
    contextText: keepContext
      ? appendDraftText(draft.contextText ?? '', prefill.contextText ?? '') || undefined
      : prefill.contextText,
    references: prefill.replace ? [] : draft.references,
    shortcut: prefill.replace ? undefined : draft.shortcut,
  };
}

export function legacyQuoteNotice(quotes: readonly MessageQuote[], hasBody: boolean) {
  const first = quotes[0];
  if (!first) return;
  if (hasBody && first.comment?.trim()) return 'commentOmitted';
  if (quotes.length > 1) return 'firstOnly';
  if (!hasBody) return first.comment?.trim() ? 'commentSent' : 'promptSent';
}

export class ConversationDrafts {
  private entries = new Map<string, ComposerDraft>();
  private listeners = new Set<() => void>();

  get(id: string) {
    return this.entries.get(id) ?? emptyComposerDraft;
  }

  hasDraftOutside(id: string) {
    for (const [key, draft] of this.entries) {
      if (key !== id && hasVisibleDraft(draft)) return true;
    }
    return false;
  }

  clearForQuoteCheck(id: string) {
    const draft = this.get(id);
    // A new edit, even one subsequently erased, replaces this submission's empty slot.
    const cleared = { ...emptyComposerDraft };
    this.entries.set(id, cleared);
    for (const notify of this.listeners) notify();
    return (restore: boolean) => {
      if (this.get(id) !== cleared) return false;
      this.set(id, restore ? draft : emptyComposerDraft);
      return true;
    };
  }

  set(id: string, draft: ComposerDraft) {
    if (draft.text || draft.quotes?.length || draft.attachments.length || draft.references.length) {
      // A cleared message must not lend its hidden material to the next one.
      const clearContext = !draft.text.trim() && (draft.contextText || draft.shortcut);
      this.entries.set(
        id,
        clearContext ? { ...draft, contextText: undefined, shortcut: undefined } : draft,
      );
    } else if (!this.entries.delete(id)) return;
    for (const notify of this.listeners) notify();
  }

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };
}
