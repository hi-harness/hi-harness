import { chatInlineImagePath, isChatInlineImagePath } from '@hi-harness/contracts/chat-attachment';

export { chatInlineImagePath, isChatInlineImagePath };

export type ChatInlinePart =
  | { kind: 'text'; text: string }
  | { kind: 'image'; path?: string; alt: string };

/** Split a Markdown prose block. Loading is limited to projected references in the current reply. */
export function splitChatInlineImages(
  text: string,
  source?: { conversationId: string; messageId: string },
): ChatInlinePart[] {
  if (!text.includes('![')) return [{ kind: 'text', text }];
  const parts: ChatInlinePart[] = [];
  let cursor = 0;
  // The server already parsed Markdown. Only recognize its image tokens in prose,
  // and suppress unfinished local destinations while the reply is still streaming.
  const tokens = /\\.|`+|!\[((?:\\.|[^\]\\\n])*)\]\(\s*/g;
  let match;
  while ((match = tokens.exec(text))) {
    if (match[0].startsWith('`')) {
      const close = text.indexOf(match[0], tokens.lastIndex);
      if (close !== -1) tokens.lastIndex = close + match[0].length;
      continue;
    }
    if (match[1] === undefined) continue;
    if (match.index > cursor) parts.push({ kind: 'text', text: text.slice(cursor, match.index) });
    const alt = match[1].replace(/\\([\[\]\\])/g, '$1');
    const start = tokens.lastIndex;
    let angle = text[start] === '<';
    let depth = 1;
    let end = start;
    for (; end < text.length && text[end] !== '\n'; end++) {
      const c = text[end];
      if (c === '\\') end++;
      else if (angle) angle = c !== '>';
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) break;
    }
    const path = text
      .slice(start, end)
      .trim()
      .replace(/^<(.+)>$/, '$1');
    const allowed =
      source &&
      depth === 0 &&
      isChatInlineImagePath(path) &&
      path ===
        chatInlineImagePath(
          source.conversationId,
          source.messageId,
          Number(path.slice(path.lastIndexOf('/') + 1)),
        );
    parts.push({ kind: 'image', alt, ...(allowed && { path }) });
    cursor = tokens.lastIndex = end + (depth === 0 ? 1 : 0);
  }
  if (cursor < text.length) parts.push({ kind: 'text', text: text.slice(cursor) });
  return parts;
}

export async function readChatInlineImage(
  path: string,
  fetchBinary: (
    path: string,
    options: { signal?: AbortSignal },
  ) => Promise<{
    status: number;
    headers: Record<string, string>;
    bodyBase64?: string;
  }>,
  signal?: AbortSignal,
): Promise<{ mimeType: string; base64: string }> {
  if (!isChatInlineImagePath(path)) throw new Error('Invalid chat image reference');
  const response = await fetchBinary(path, signal ? { signal } : {});
  const mimeType = response.headers['content-type'] ?? response.headers['Content-Type'] ?? '';
  if (
    response.status !== 200 ||
    !response.bodyBase64 ||
    !/^image\/(png|jpeg|gif|webp)$/.test(mimeType)
  ) {
    throw new Error('Chat image unavailable');
  }
  return { mimeType, base64: response.bodyBase64 };
}
