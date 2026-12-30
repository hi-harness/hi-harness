import type { ArtifactPreview, ConversationArtifact } from '@hi-harness/contracts';

export type MobileFile = (
  | ConversationArtifact
  | { title: string; messageId: string; offset: number }
) & { openExternally?: boolean };

const imageExtensions: Record<string, string> = {
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
};

export function safeExportFilename(artifact: MobileFile, preview: ArtifactPreview): string {
  const base =
    artifact.title
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'artifact';
  const ext =
    preview.kind === 'pdf'
      ? '.pdf'
      : preview.kind === 'markdown'
        ? '.md'
        : preview.kind === 'html'
          ? '.html'
          : preview.kind === 'audio'
            ? '.wav'
            : preview.kind === 'image'
              ? (imageExtensions[preview.mimeType] ?? '.jpg')
              : 'subtype' in artifact && artifact.subtype
                ? '.' + artifact.subtype
                : '.txt';
  return base.toLowerCase().endsWith(ext) ? base : base + ext;
}
