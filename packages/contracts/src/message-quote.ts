import { z } from 'zod';
import type { ChatMessage, ChatSnapshot } from './chat.js';

export const MessageQuoteInputSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('message'), messageId: z.string().min(1).max(200) }),
  z.strictObject({
    mode: z.literal('selection'),
    messageId: z.string().min(1).max(200),
    text: z.string().min(1).max(32_000),
  }),
]);
export type MessageQuoteInput = z.infer<typeof MessageQuoteInputSchema>;

const [whole, selection] = MessageQuoteInputSchema.options;
const comment = z.string().optional();
export const MessageQuotesInputSchema = z
  .array(z.discriminatedUnion('mode', [whole.extend({ comment }), selection.extend({ comment })]))
  .min(1);
export type MessageQuotesInput = z.infer<typeof MessageQuotesInputSchema>;

export interface MessageQuote {
  mode: 'message' | 'selection';
  messageId: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
  comment?: string;
}

export function canQuoteMessage(
  message: ChatMessage,
  chat: Pick<ChatSnapshot, 'runId' | 'status'>,
): boolean {
  const isUnfinishedReply =
    message.role === 'assistant' &&
    message.runId !== undefined &&
    message.runId === chat.runId &&
    !['succeeded', 'failed', 'cancelled'].includes(chat.status);
  return (
    Boolean((message.text || message.quotes?.[0]?.text || message.quote?.text)?.trim()) &&
    message.origin !== 'event' &&
    message.origin !== 'session' &&
    message.source?.kind !== 'goal' &&
    !isUnfinishedReply
  );
}
