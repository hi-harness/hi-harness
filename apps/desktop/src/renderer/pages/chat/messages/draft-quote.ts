import type { ChatQuoteInput } from '@hi-harness/client-sdk';
import type { ChatMessage, MessageQuote } from '@hi-harness/contracts';

export type QuoteSelection = { text: string; offsets: { start: number; end: number } };

export type DraftQuote = {
  localId: string;
  preview: MessageQuote;
  visibleText?: string;
  selection?: QuoteSelection['offsets'];
};

export function createDraftQuote(
  source: ChatMessage,
  selection?: QuoteSelection,
  visibleText?: string,
): DraftQuote {
  return {
    localId: crypto.randomUUID(),
    preview: {
      mode: selection ? 'selection' : 'message',
      messageId: source.id,
      role: source.role,
      text: selection ? selection.text : source.text || source.quote?.text || '',
      createdAt: source.createdAt,
    },
    ...(selection && { selection: selection.offsets }),
    ...(visibleText && { visibleText }),
  };
}

// Only selected text belongs in the request. The Runtime resolves whole messages by ID.
export function quoteInput({ preview }: DraftQuote): ChatQuoteInput {
  const { mode, messageId, text, comment } = preview;
  const input: ChatQuoteInput =
    mode === 'selection' ? { mode, messageId, text } : { mode, messageId };
  if (comment?.trim()) input.comment = comment;
  return input;
}

export type QuoteEntry = { item: DraftQuote; index: number };

export function quotesByMessage(quotes: readonly DraftQuote[]) {
  const groups = new Map<string, QuoteEntry[]>();
  quotes.forEach((item, index) => {
    const id = item.preview.messageId;
    const entry = { item, index };
    const group = groups.get(id);
    if (group) group.push(entry);
    else groups.set(id, [entry]);
  });
  return groups;
}
