import type { MessageQuote } from '@hi-harness/contracts';

export const messageInputLimit = 32_000;

// Only the snapshot belongs in model input. UI anchors, draft keys and numbering stay local.
export function promptQuote({ mode, messageId, role, text, createdAt, comment }: MessageQuote) {
  return {
    mode,
    messageId,
    role,
    text,
    createdAt,
    ...(comment?.trim() ? { comment } : {}),
  };
}

export function quoteVariables(message: string, quotes: readonly MessageQuote[]) {
  return { quotes: JSON.stringify(quotes.map(promptQuote)), message };
}

export function measureMessageInput(text: string) {
  return { text, length: text.length, excess: Math.max(0, text.length - messageInputLimit) };
}
