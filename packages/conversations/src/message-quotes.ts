import {
  ApplicationError,
  canQuoteMessage,
  type ChatMessage,
  type ChatSnapshot,
  type ConversationView,
  type MessageQuote,
  type MessageQuotesInput,
} from '@hi-harness/contracts';
import { createPromptService } from '@hi-harness/prompts';

export async function renderMessageQuotes(quotes: readonly MessageQuote[], message: string) {
  // Repeated references can expand a small request far beyond the delivery limit.
  const limit = 32_000;
  let size = message.length;
  for (const quote of quotes) {
    size += quote.text.length + (quote.comment?.length ?? 0);
    if (size > limit) throw new ApplicationError('invalid_request', 'Message too long');
  }
  const { text } = await createPromptService().render({
    id: 'conversation.message-quotes',
    version: '2.0.0',
    variables: { quotes: JSON.stringify(quotes), message },
  });
  return text;
}

export function quoteHistoryText(body: string, quotes?: readonly MessageQuote[]) {
  if (!quotes?.length) return body;
  const parts = body ? [body] : [];
  for (const { text, comment } of quotes) {
    const excerpt = '> ' + text.replace(/\r\n?|\n/g, '\n> ');
    parts.push(comment ? excerpt + '\n↳ ' + comment.replace(/\r\n?|\n/g, '\n↳ ') : excerpt);
  }
  return parts.join('\n\n');
}

export async function resolveMessageQuotes(
  items: MessageQuotesInput,
  purpose: ConversationView['purpose'],
  read: (window: number | { messageId: string }) => Promise<ChatSnapshot | null>,
): Promise<MessageQuote[]> {
  // Native history and synthesized legacy replies may have no stored message row.
  const merged = purpose === 'history' || items.some((q) => q.messageId.startsWith('assistant-'));
  const ids = new Set(items.map((q) => q.messageId));
  const sources = new Map<string, ChatMessage>();
  for (const messageId of ids) {
    const view = await read(merged ? Number.MAX_SAFE_INTEGER : { messageId });
    if (!view) throw new ApplicationError('not_found', 'Conversation not found');
    for (const source of view.messages) {
      if (!ids.has(source.id) || sources.has(source.id)) continue;
      if (canQuoteMessage(source, view)) sources.set(source.id, source);
    }
    if (merged ? sources.size !== ids.size : !sources.has(messageId))
      throw new ApplicationError('invalid_request', 'Message cannot be quoted');
    if (merged) break;
  }

  // Only reads are deduplicated. Each selection and comment belongs to its own entry.
  return items.map((item) => {
    const source = sources.get(item.messageId)!;
    const text = item.mode === 'selection' ? item.text : source.text || source.quote?.text || '';
    if (!text.trim()) throw new ApplicationError('invalid_request', 'Empty quote');
    return {
      mode: item.mode,
      messageId: source.id,
      role: source.role,
      text,
      createdAt: source.createdAt,
      ...(item.comment?.trim() ? { comment: item.comment } : {}),
    };
  });
}
