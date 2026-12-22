import type { MessageQuote } from '@hi-harness/contracts';
import template from '../templates/conversation/message-quote.v1.2.md?raw' with { type: 'text' };
import {
  measureMessageInput,
  messageInputLimit,
  promptQuote,
  quoteVariables,
} from './message-quote.js';
import { renderTemplate } from './render-template.js';

const envelopeLength = renderTemplate(template, { quotes: '[]', message: '' }).length;

/** Count UTF-16 code units without materializing the expanded prompt. */
export function measureMessageQuoteInput(message: string, quotes: readonly MessageQuote[]) {
  let length = message.length;
  if (quotes.length) {
    length += envelopeLength + quotes.length - 1; // One comma between adjacent entries.
    const escapedLengths = new Map<string, number>();
    for (const quote of quotes) {
      let escaped = escapedLengths.get(quote.text);
      if (escaped === undefined) {
        // The empty text in the metadata already includes the two JSON string delimiters.
        escaped = JSON.stringify(quote.text).length - 2;
        escapedLengths.set(quote.text, escaped);
      }
      length += JSON.stringify({ ...promptQuote(quote), text: '' }).length + escaped;
    }
  }
  return { length, excess: Math.max(0, length - messageInputLimit) };
}

export function compileMessageQuoteInput(message: string, quotes: readonly MessageQuote[]) {
  return measureMessageInput(
    quotes.length ? renderTemplate(template, quoteVariables(message, quotes)) : message,
  );
}
