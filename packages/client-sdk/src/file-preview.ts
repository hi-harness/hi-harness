import {
  DOCUMENT_PREVIEW_MAX_BYTES,
  FILE_DOWNLOAD_MAX_BYTES,
  type ArtifactPreview,
  type ChatMessage,
  type ConversationArtifact,
} from '@hi-harness/contracts';

export type ChatFileReference = { id: string } | { messageId: string; offset: number };
export interface ChatFileOptions {
  download?: boolean;
  onAutoDownload?: () => void;
  signal?: AbortSignal;
}

/** Prefer the Run's last reply; until one arrives, keep deliverables with its query. */
export function artifactsByMessage(
  messages: readonly ChatMessage[],
  artifacts: readonly ConversationArtifact[],
) {
  const last = new Map<string, string>();
  for (const message of messages) {
    const runId =
      message.runId ?? (message.source?.kind === 'speak' ? message.source.runId : undefined);
    if (runId && (message.role === 'assistant' || !last.has(runId))) last.set(runId, message.id);
  }
  const grouped = new Map<string, ConversationArtifact[]>();
  for (const artifact of artifacts) {
    const id = artifact.runId && last.get(artifact.runId);
    if (id) grouped.set(id, [...(grouped.get(id) ?? []), artifact]);
  }
  return grouped;
}

export function messageFileReference(message: Pick<ChatMessage, 'id' | 'fileLinks'>, href: string) {
  const ref = message.fileLinks?.find(({ offset }) => href === '#hh-file-' + offset);
  if (ref) return { messageId: message.id, offset: ref.offset, title: ref.name };
}

export function fileSizeLabel(bytes: number) {
  const size = bytes / (1024 * 1024);
  return Number.isInteger(size) ? size + ' MiB' : Math.ceil(size * 100) / 100 + ' MiB';
}

export function canDownloadFile(file: ArtifactPreview) {
  if (file.kind === 'unavailable')
    return (
      file.reasonCode === 'unsupported_type' ||
      file.reasonCode === 'invalid_utf8' ||
      (file.reasonCode === 'too_large' &&
        file.actualBytes !== undefined &&
        file.actualBytes <= FILE_DOWNLOAD_MAX_BYTES)
    );
  return file.kind !== 'link' && file.kind !== 'download';
}

function base64Size(value: string) {
  if (value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) throw new Error('Invalid file payload');
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  if (value.indexOf('=') !== (padding ? value.length - padding : -1))
    throw new Error('Invalid file padding');
  return (value.length / 4) * 3 - padding;
}

/** Reject oversized payloads before decoding base64 or passing content to a renderer. */
export function checkedFilePreview(
  file: ArtifactPreview,
  options: ChatFileOptions = {},
): ArtifactPreview {
  if (file.kind === 'unavailable') return file;
  if (file.kind === 'link') {
    const url = new URL(file.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('Invalid link');
    return file;
  }
  if ((file.kind === 'download') !== Boolean(options.download))
    throw new Error('Unexpected file response');
  const actualBytes =
    'base64' in file ? base64Size(file.base64) : new TextEncoder().encode(file.content).byteLength;
  if (actualBytes > FILE_DOWNLOAD_MAX_BYTES)
    return {
      kind: 'unavailable',
      reasonCode: 'too_large',
      actualBytes,
      maxBytes: FILE_DOWNLOAD_MAX_BYTES,
      reason: 'File too large',
    };
  if (actualBytes > DOCUMENT_PREVIEW_MAX_BYTES && 'content' in file)
    return {
      kind: 'unavailable',
      reasonCode: 'too_large',
      actualBytes,
      maxBytes: DOCUMENT_PREVIEW_MAX_BYTES,
      reason: 'Document exceeds the preview limit.',
    };
  if (file.kind === 'image' && !/^image\/(png|jpeg|webp|gif)$/.test(file.mimeType))
    throw new Error('Invalid image');
  if (
    file.kind === 'pdf' &&
    (file.mimeType !== 'application/pdf' || !/^JVBERi[0-3]/.test(file.base64))
  )
    throw new Error('Invalid PDF');
  if (file.kind === 'download') {
    const name = file.name
      .replace(/[\\/<>:"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_')
      .replace(/^[. ]+|[. ]+$/g, '');
    return { ...file, name: name || 'download' };
  }
  return file;
}

/** Only used by browser clients. Keep individual string allocations bounded. */
export function fileBlob(file: Extract<ArtifactPreview, { kind: 'pdf' | 'download' }>) {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < file.base64.length; i += 65536) {
    const binary = atob(file.base64.slice(i, i + 65536));
    const bytes = new Uint8Array(binary.length);
    for (let j = 0; j < binary.length; j++) bytes[j] = binary.charCodeAt(j);
    parts.push(bytes);
  }
  return new Blob(parts, {
    type: file.kind === 'pdf' ? 'application/pdf' : 'application/octet-stream',
  });
}

export function saveBrowserFile(file: Extract<ArtifactPreview, { kind: 'download' }>) {
  const anchor = document.createElement('a');
  anchor.download = file.name;
  anchor.href = URL.createObjectURL(fileBlob(file));
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
}
