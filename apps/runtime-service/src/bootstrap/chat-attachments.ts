import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  ApplicationError,
  CHAT_ATTACHMENT_ID_PATTERN,
  CHAT_ATTACHMENT_MAX_BYTES,
  CHAT_ATTACHMENT_MAX_PER_MESSAGE,
  dataScopeKey,
  type ChatAttachmentView,
  type RequestContext,
} from '@hi-harness/contracts';
import { attachmentMarkdown } from '@hi-harness/contracts/chat-attachment';
import {
  canonicalWorkspaceRoot,
  ensurePrivateDirectory,
  listRegularFiles,
  prepareAgentWorkspace,
  readWorkspaceBytes,
  removeDirectory,
  resolveWorkspaceFile,
  updatePrivateBytesFile,
  WorkspaceReadError,
} from '@hi-harness/fs';
import type { StorageService, StorageTransaction, StoredRecord } from '@hi-harness/storage';

const COLLECTION = 'chat-attachments';
const ORPHAN_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const UPLOAD_WINDOW_MS = 60 * 60 * 1000;
const MAX_UPLOADS_PER_WINDOW = 60;

interface StoredChatAttachment {
  attachmentId: string;
  relativePath: string;
  name: string;
  kind: 'image' | 'file';
  mimeType: string;
  sizeBytes: number;
  conversationId: string | null;
  createdAt: string;
  deleting?: true;
}

export interface ChatAttachmentService {
  upload(
    context: RequestContext,
    input: { name: string; bytes: Uint8Array },
  ): Promise<ChatAttachmentView>;
  prepareForConversation: import('@hi-harness/gateway').GatewayChatAttachments['prepareForConversation'];
  read(
    context: RequestContext,
    attachmentId: string,
  ): Promise<ChatAttachmentView & { mimeType: string; sizeBytes: number; bytes: Uint8Array }>;
  cleanupOrphans(context: RequestContext, nowMs?: number): Promise<number>;
}

const IMAGE_EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
};

function detectImageMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return undefined;
}

function sanitizeAttachmentName(rawName: string, imageMime?: string): string {
  const normalized = rawName.replaceAll('\\', '/').trim();
  const base = path.posix.basename(normalized);
  if (!base || base === '.' || base === '..' || /[\u0000-\u001f\u007f]/.test(base)) {
    throw new ApplicationError('invalid_request', 'Invalid attachment filename');
  }
  let safe = base.replace(/[<>:"|?*]/g, '_').slice(0, 180);
  if (!safe || safe === '.' || safe === '..') safe = 'attachment';
  if (imageMime) {
    const ext = path.extname(safe).toLowerCase();
    const recognizedImageMime = MIME_BY_EXTENSION[ext];
    if (!recognizedImageMime?.startsWith('image/')) {
      const suffix = IMAGE_EXTENSION_BY_MIME[imageMime] ?? '.png';
      safe = safe.slice(0, 180 - suffix.length) + suffix;
    }
  }
  return safe;
}

function guessFallbackMime(
  name: string,
  bytes: Uint8Array,
): { kind: 'image' | 'file'; mimeType: string } {
  const detectedImage = detectImageMime(bytes);
  if (detectedImage) return { kind: 'image', mimeType: detectedImage };
  const ext = path.extname(name).toLowerCase();
  const byExt = MIME_BY_EXTENSION[ext];
  if (byExt && !byExt.startsWith('image/')) {
    return { kind: 'file', mimeType: byExt };
  }
  return { kind: 'file', mimeType: 'application/octet-stream' };
}

export function createChatAttachmentService(options: {
  storage: StorageService;
  workspace(context: RequestContext): Promise<string>;
  maxUploadsPerHour?: number;
  now?: () => number;
  removeDir?: (directory: string) => Promise<void>;
}): ChatAttachmentService {
  const maxUploadsPerHour = options.maxUploadsPerHour ?? MAX_UPLOADS_PER_WINDOW;
  const now = options.now ?? (() => Date.now());
  const removeDir = options.removeDir ?? removeDirectory;
  const uploadTimestamps = new Map<string, number[]>();
  const lastCleanupByScope = new Map<string, number>();

  function enforceRateLimit(context: RequestContext): void {
    const key = `${context.scope.tenantId}:${context.scope.accountId}`;
    const current = now();
    const recent = (uploadTimestamps.get(key) ?? []).filter(
      (ts) => current - ts < UPLOAD_WINDOW_MS,
    );
    if (recent.length >= maxUploadsPerHour) {
      uploadTimestamps.set(key, recent);
      throw new ApplicationError('rate_limited', 'Attachment upload rate limit exceeded');
    }
    recent.push(current);
    uploadTimestamps.set(key, recent);
  }

  async function resolveAgentWorkspace(context: RequestContext): Promise<string> {
    const workspace = await options.workspace(context);
    await prepareAgentWorkspace(workspace);
    return canonicalWorkspaceRoot(workspace);
  }

  async function cleanupOrphans(context: RequestContext, nowMs = now()): Promise<number> {
    const cutoff = nowMs - ORPHAN_TTL_MS;
    let cursor: string | undefined;
    let root: string | undefined;
    let deleted = 0;
    do {
      const page = await options.storage.transaction(context, (tx) =>
        tx.list<StoredChatAttachment>(COLLECTION, { limit: 100, ...(cursor ? { cursor } : {}) }),
      );
      cursor = page.nextCursor;
      const expired = page.items.filter(
        ({ id, value }) =>
          CHAT_ATTACHMENT_ID_PATTERN.test(id) &&
          value.conversationId === null &&
          Date.parse(value.createdAt) <= cutoff,
      );
      if (!expired.length) continue;
      root ??= path.join(await resolveAgentWorkspace(context), '.hh-attachments');

      // Claim before touching disk. A message commit and a cleanup claim both compare
      // the same revision. If the process exits, the next sweep resumes claimed rows.
      const claimed = await options.storage.transaction(context, async (tx) => {
        const ids: string[] = [];
        for (const { id } of expired) {
          const row = await tx.get<StoredChatAttachment>(COLLECTION, id);
          if (!row || row.value.conversationId !== null) continue;
          if (!row.value.deleting) {
            await tx.put(COLLECTION, {
              id,
              expectedRevision: row.revision,
              value: { ...row.value, deleting: true },
            });
          }
          ids.push(id);
        }
        return ids;
      });
      const removed: string[] = [];
      for (const id of claimed) {
        try {
          await removeDir(path.join(root, id));
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') continue;
        }
        removed.push(id);
      }
      if (removed.length) {
        deleted += await options.storage.transaction(context, async (tx) => {
          let count = 0;
          for (const id of removed) {
            const row = await tx.get<StoredChatAttachment>(COLLECTION, id);
            if (!row?.value.deleting) continue;
            await tx.delete(COLLECTION, id);
            count++;
          }
          return count;
        });
      }
    } while (cursor);
    return deleted;
  }

  return {
    async upload(context, input) {
      enforceRateLimit(context);
      if (input.bytes.byteLength <= 0) {
        throw new ApplicationError('invalid_request', 'Attachment payload is empty');
      }
      if (input.bytes.byteLength > CHAT_ATTACHMENT_MAX_BYTES) {
        throw new ApplicationError('too_large', 'Attachment exceeds 20 MiB limit');
      }
      const detectedImageMime = detectImageMime(input.bytes);
      const safeName = sanitizeAttachmentName(input.name, detectedImageMime);
      const { kind, mimeType } = detectedImageMime
        ? { kind: 'image' as const, mimeType: detectedImageMime }
        : guessFallbackMime(safeName, input.bytes);
      const workspace = await resolveAgentWorkspace(context);
      const attachmentId = randomUUID();
      const attachmentsRoot = path.join(workspace, '.hh-attachments');
      const targetDir = path.join(attachmentsRoot, attachmentId);
      await ensurePrivateDirectory(attachmentsRoot);
      const relativePath = path.posix.join('.hh-attachments', attachmentId, safeName);
      const targetPath = path.join(targetDir, safeName);
      // Reserve a recoverable orphan before writing any payload. No ID reaches the
      // caller until the workspace file is verified. An interrupted write stays
      // eligible for the existing sweep, which never scans Desktop directories.
      const record: StoredChatAttachment = {
        attachmentId,
        relativePath,
        name: safeName,
        kind,
        mimeType,
        sizeBytes: input.bytes.byteLength,
        conversationId: null,
        createdAt: new Date(now()).toISOString(),
      };
      await options.storage.transaction(context, async (tx) => {
        await tx.put(COLLECTION, {
          id: attachmentId,
          expectedRevision: null,
          value: record,
        });
      });

      await ensurePrivateDirectory(targetDir);
      await updatePrivateBytesFile(targetPath, CHAT_ATTACHMENT_MAX_BYTES, async () => input.bytes);
      await resolveWorkspaceFile(workspace, relativePath, CHAT_ATTACHMENT_MAX_BYTES);

      const scopeKey = dataScopeKey(context.scope);
      const lastCleanup = lastCleanupByScope.get(scopeKey) ?? 0;
      if (now() - lastCleanup >= CLEANUP_INTERVAL_MS) {
        lastCleanupByScope.set(scopeKey, now());
        void cleanupOrphans(context).catch(() => {});
      }

      return {
        attachmentId: record.attachmentId,
        name: record.name,
        kind: record.kind,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
      };
    },

    async prepareForConversation(context, conversationId, attachmentIds) {
      if (
        !Array.isArray(attachmentIds) ||
        attachmentIds.length === 0 ||
        attachmentIds.length > CHAT_ATTACHMENT_MAX_PER_MESSAGE
      ) {
        throw new ApplicationError('invalid_request', 'Invalid attachment count');
      }
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const rawId of attachmentIds) {
        if (typeof rawId !== 'string' || !CHAT_ATTACHMENT_ID_PATTERN.test(rawId)) {
          throw new ApplicationError('invalid_request', 'Invalid attachment ID');
        }
        if (!seen.has(rawId)) {
          seen.add(rawId);
          uniqueIds.push(rawId);
        }
      }

      const workspace = await resolveAgentWorkspace(context);
      const resolveRecords = async (tx: StorageTransaction) => {
        const resolved: StoredRecord<StoredChatAttachment>[] = [];
        for (const id of uniqueIds) {
          const found = await tx.get<StoredChatAttachment>(COLLECTION, id);
          if (!found || found.value.deleting) {
            throw new ApplicationError('not_found', 'Attachment not found');
          }
          if (found.value.conversationId && found.value.conversationId !== conversationId) {
            throw new ApplicationError('forbidden', 'Attachment belongs to another conversation');
          }
          resolved.push(found);
        }
        return resolved;
      };
      const records = await options.storage.transaction(context, resolveRecords);

      const markdownLines: string[] = [];
      for (const { value: record } of records) {
        try {
          const resolvedPath = await resolveWorkspaceFile(
            workspace,
            record.relativePath,
            CHAT_ATTACHMENT_MAX_BYTES,
          );
          markdownLines.push(
            attachmentMarkdown({
              path: resolvedPath.replaceAll('\\', '/'),
              name: record.name,
              kind: record.kind,
            }),
          );
        } catch (error) {
          if (error instanceof WorkspaceReadError) {
            throw new ApplicationError('not_found', 'Attachment file is no longer available');
          }
          throw error;
        }
      }
      return {
        lines: markdownLines,
        async bind(tx) {
          for (const row of await resolveRecords(tx)) {
            if (row.value.conversationId === conversationId) continue;
            await tx.put(COLLECTION, {
              id: row.id,
              expectedRevision: row.revision,
              value: { ...row.value, conversationId },
            });
          }
        },
      };
    },

    async read(context, attachmentId) {
      if (!CHAT_ATTACHMENT_ID_PATTERN.test(attachmentId)) {
        throw new ApplicationError('invalid_request', 'Invalid attachment ID');
      }
      const workspace = await resolveAgentWorkspace(context);
      const stored = await options.storage.transaction(context, (tx) =>
        tx.get<StoredChatAttachment>(COLLECTION, attachmentId),
      );
      if (stored) {
        try {
          const bytes = await readWorkspaceBytes(
            workspace,
            stored.value.relativePath,
            CHAT_ATTACHMENT_MAX_BYTES,
          );
          return {
            attachmentId: stored.value.attachmentId,
            name: stored.value.name,
            kind: stored.value.kind,
            mimeType: stored.value.mimeType,
            sizeBytes: bytes.byteLength,
            bytes,
          };
        } catch (error) {
          if (error instanceof WorkspaceReadError) {
            throw new ApplicationError(
              error.code === 'too_large' ? 'too_large' : 'not_found',
              'Attachment file is not readable',
            );
          }
          throw error;
        }
      }

      // Interop fallback for attachments saved directly by Desktop native bridge under
      // `<agentWorkspace>/.hh-attachments/<uuid>/<safeName>`.
      const directory = path.join(workspace, '.hh-attachments', attachmentId);
      const files = await listRegularFiles(directory).catch(() => []);
      if (files.length !== 1) {
        throw new ApplicationError('not_found', 'Attachment not found');
      }
      const fileName = files[0]!;
      const relativePath = path.posix.join('.hh-attachments', attachmentId, fileName);
      try {
        const bytes = await readWorkspaceBytes(workspace, relativePath, CHAT_ATTACHMENT_MAX_BYTES);
        const { kind, mimeType } = guessFallbackMime(fileName, bytes);
        return {
          attachmentId,
          name: fileName,
          kind,
          mimeType,
          sizeBytes: bytes.byteLength,
          bytes,
        };
      } catch (error) {
        if (error instanceof WorkspaceReadError) {
          throw new ApplicationError(
            error.code === 'too_large' ? 'too_large' : 'not_found',
            'Attachment file is not readable',
          );
        }
        throw error;
      }
    },

    cleanupOrphans,
  };
}
