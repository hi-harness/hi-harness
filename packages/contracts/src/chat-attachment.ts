export interface ParsedAttachmentLink {
  kind: 'file' | 'image';
  name: string;
  path: string;
}

export interface ChatAttachmentView {
  attachmentId: string;
  name: string;
  kind: 'file' | 'image';
  mimeType?: string;
  sizeBytes?: number;
}

export const CHAT_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const CHAT_ATTACHMENT_MAX_PER_MESSAGE = 8;
export const CHAT_ATTACHMENT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function attachmentIdFromPath(path: string): string | undefined {
  const normalized = path.replaceAll('\\', '/');
  const marker = '/.hh-attachments/';
  const index = normalized.lastIndexOf(marker);
  if (index < 0) return undefined;
  const rest = normalized.slice(index + marker.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  const candidate = rest.slice(0, slash);
  return CHAT_ATTACHMENT_ID_PATTERN.test(candidate) ? candidate : undefined;
}

export function extractAttachmentViews(text: string): {
  text: string;
  attachments: ChatAttachmentView[];
} {
  const extracted = extractAttachmentLinks(text);
  const attachments: ChatAttachmentView[] = [];
  for (const item of extracted.attachments) {
    const attachmentId = attachmentIdFromPath(item.path);
    if (!attachmentId) continue;
    attachments.push({
      attachmentId,
      name: item.name,
      kind: item.kind,
    });
  }
  return {
    text: extracted.text,
    attachments,
  };
}

export function attachmentMarkdown(file: { path: string; name: string; kind: 'file' | 'image' }) {
  const name = file.name.replace(/[\[\]\\]/g, '\\$&');
  const path = /^[A-Za-z]:[\\/]/.test(file.path) ? file.path.replaceAll('\\', '/') : file.path;
  const segments = path.split('/');
  return (
    (file.kind === 'image' ? '!' : '') +
    '[' +
    name +
    '](<' +
    segments
      .map((part, index) =>
        index === 0 && /^[A-Za-z]:$/.test(part)
          ? part
          : encodeURIComponent(part).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16)),
      )
      .join('/') +
    '>)'
  );
}

const attachmentLinePattern = /^(!?)\[((?:\\.|[^\]\\])*)\]\(<((?:\/|[A-Za-z]:\/)[^>\r\n]+)>\)$/;

function decodeAttachmentPath(raw: string): string | undefined {
  try {
    return raw
      .split('/')
      .map((part, index) =>
        index === 0 && /^[A-Za-z]:$/.test(part) ? part : decodeURIComponent(part),
      )
      .join('/');
  } catch {
    return undefined;
  }
}

/** Extract `.hh-attachments/` links from user-submitted markdown while preserving remaining text. */
export function extractAttachmentLinks(text: string): {
  text: string;
  attachments: ParsedAttachmentLink[];
} {
  const attachments: ParsedAttachmentLink[] = [];
  const kept: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = attachmentLinePattern.exec(line.trim());
    if (match && match[3]!.includes('/.hh-attachments/')) {
      const path = decodeAttachmentPath(match[3]!);
      if (path) {
        attachments.push({
          kind: match[1] === '!' ? 'image' : 'file',
          name: match[2]!.replace(/\\([\[\]\\])/g, '$1'),
          path,
        });
        continue;
      }
    }
    kept.push(line);
  }
  return {
    text: kept.join('\n').trim(),
    attachments,
  };
}

/** Only the server resolves the original local path. */
export function chatInlineImagePath(
  conversationId: string,
  messageId: string,
  index: number,
): string {
  const segment = (id: string) =>
    encodeURIComponent(id).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'));
  return `/v1/chat/conversations/${segment(conversationId)}/messages/${segment(messageId)}/inline-images/${index}`;
}

export function isChatInlineImagePath(path: string): boolean {
  const match =
    /^\/v1\/chat\/conversations\/([^/?#]+)\/messages\/([^/?#]+)\/inline-images\/(0|[1-9]\d*)$/.exec(
      path,
    );
  if (!match || !Number.isSafeInteger(Number(match[3]))) return false;
  try {
    const conversation = decodeURIComponent(match[1]!);
    const message = decodeURIComponent(match[2]!);
    return (
      [conversation, message].every(
        (id) => id !== '.' && id !== '..' && !/[\x00-\x1f\x7f]/.test(id),
      ) && chatInlineImagePath(conversation, message, Number(match[3])) === path
    );
  } catch {
    return false;
  }
}
