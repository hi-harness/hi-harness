/** Characters a model re-spaces or drops when it copies a quote out of Markdown text. */
const loose = /[\s*`_~]/u;
/** Full-width punctuation that models retype as ASCII when quoting Chinese text. */
const halfWidth: Record<string, string> = {
  '，': ',',
  '。': '.',
  '：': ':',
  '；': ';',
  '？': '?',
  '！': '!',
  '（': '(',
  '）': ')',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
};
/** One UTF-16 unit in, one out, so positions in the folded text map back to the source. */
const fold = (unit: string) =>
  halfWidth[unit] ?? (unit >= 'A' && unit <= 'Z' ? unit.toLowerCase() : unit);

function locate(fragment: string, text: string, earliest = false): string | undefined {
  const index = text.indexOf(fragment);
  const exact = index >= 0 ? fragment : undefined;
  if (exact && (!earliest || index === 0)) return exact;
  let compact = '';
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (loose.test(text[i]!)) continue;
    compact += fold(text[i]!);
    at.push(i);
  }
  let needle = '';
  for (const unit of fragment) if (!loose.test(unit)) needle += fold(unit);
  // A very short loose match could land anywhere; exact matches above have no such limit.
  if (needle.length < 4) return exact;
  const start = compact.indexOf(needle);
  if (start < 0 || (exact && at[start]! >= index)) return exact;
  return text.slice(at[start]!, at[start + needle.length - 1]! + 1);
}

/**
 * Exact source substrings for a model-written quote, or undefined when none of it is in the source.
 * Models often join non-adjacent passages with an ellipsis or lose Markdown emphasis; each passage
 * is mapped back to the source's own characters, so stored evidence stays verbatim. Passages of an
 * ellipsis-joined quote that cannot be found are left out rather than stored unverified.
 */
export function groundQuote(quote: string, text: string) {
  const whole = locate(quote, text);
  if (whole) return { quotes: [whole], complete: true };
  const quotes: string[] = [];
  let remaining = text;
  let complete = true;
  for (const fragment of quote.split(/\.{3,}|…+/u)) {
    const part = fragment.trim();
    if (!part) continue;
    // Prefer the earliest tolerant match so a later exact copy cannot hide a valid sequence.
    const match = complete && locate(part, remaining, true);
    if (match) {
      quotes.push(match);
      remaining = remaining.slice(remaining.indexOf(match) + match.length);
    } else {
      complete = false;
      const recovered = locate(part, text);
      if (recovered) quotes.push(recovered);
    }
  }
  return quotes.length ? { quotes, complete } : undefined;
}
