import { z } from 'zod';
import { ApplicationError } from './errors.js';
import type { ChatMessage, ChatSnapshot } from './chat.js';

const source = {
  messageId: z.string().min(1).max(200),
  comment: z.string().optional(),
};

export const MessageQuoteInputSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('message'), ...source }),
  z.strictObject({
    mode: z.literal('selection'),
    ...source,
    text: z.string().min(1).max(32_000),
  }),
]);
export type MessageQuoteInput = z.infer<typeof MessageQuoteInputSchema>;

/** Parse the quote fields of a request, not the enclosing message or a stored row. */
export const MessageQuoteRequestSchema = z
  .strictObject({
    quote: MessageQuoteInputSchema.optional(),
    quotes: z.array(MessageQuoteInputSchema).optional(),
  })
  .refine(({ quote, quotes }) => quote === undefined || quotes === undefined, {
    message: 'Specify either quote or quotes, not both',
    path: ['quotes'],
  })
  .transform(({ quote, quotes }) =>
    (quotes ?? (quote ? [quote] : [])).map(({ comment, ...item }) =>
      comment?.trim() ? { ...item, comment } : item,
    ),
  );

export interface MessageQuote {
  mode: 'message' | 'selection';
  messageId: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
  comment?: string;
}

/** Normalize one row at a time. Repeated selections, even identical ones, are intentional. */
export function readMessageQuotes(
  message: Pick<ChatMessage, 'quote' | 'quotes'>,
): readonly MessageQuote[] {
  if (message.quotes?.length) return message.quotes;
  return message.quote ? [message.quote] : [];
}

export function parseMessageQuoteFields(fields: {
  quote?: unknown;
  quotes?: unknown;
}): MessageQuoteInput[] {
  const result = MessageQuoteRequestSchema.safeParse(fields);
  if (result.success) return result.data;
  throw new ApplicationError('invalid_request', 'Invalid quote fields');
}

/** Flatten for copying or re-quoting only; an old comment is not a new request. */
export function visibleQuoteText(message: Pick<ChatMessage, 'quote' | 'quotes' | 'text'>) {
  return message.text.trim()
    ? message.text
    : readMessageQuotes(message)
        .flatMap((item) => (item.comment ? [item.text, item.comment] : [item.text]))
        .join('\n\n');
}

/** Restore history as data, not a second copy of the executable prompt. */
export function quoteHistoryText(
  message: Pick<ChatMessage, 'quote' | 'quotes' | 'text'> & { displayText?: string },
) {
  const quotes = readMessageQuotes(message);
  if (!quotes.length) return message.text;
  return JSON.stringify({
    quotes: quotes.map(({ text, comment }) => ({ text, comment })),
    message: message.displayText ?? '',
  });
}

export function canUseMessageActions(
  message: ChatMessage,
  chat: Pick<ChatSnapshot, 'runId' | 'status'>,
): boolean {
  // A published speak message is complete. Its source.runId only identifies the publisher.
  const streaming =
    message.role === 'assistant' &&
    message.runId !== undefined &&
    message.runId === chat.runId &&
    !['succeeded', 'failed', 'cancelled'].includes(chat.status);
  return (
    (Boolean(message.text.trim()) || readMessageQuotes(message).some((item) => item.text.trim())) &&
    message.origin !== 'event' &&
    message.origin !== 'session' &&
    message.source?.kind !== 'goal' &&
    !streaming
  );
}

export const canQuoteMessage = canUseMessageActions;
