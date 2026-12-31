import type { Connection } from './browser.js';
import type {
  AgentView,
  ConversationView,
  RuntimePermission,
  ChatAttachmentView,
  ChatSnapshot,
  RuntimeApproval,
  RuntimeApprovalDecision,
  AttentionItem,
} from '@hi-harness/contracts';
import {
  chatAttachmentUploadPath,
  chatAttachmentContentPath,
  isChatInlineImagePath,
  isChatMediaPath,
  readChatInlineImage,
  createChatClient,
  createIngestionClient,
} from '@hi-harness/client-sdk';
import type { ApprovalDecision, RunStep } from './ui/index';
export type Agent = Pick<AgentView, 'agentId' | 'name'>;
export type Conversation = Pick<
  ConversationView,
  'conversationId' | 'title' | 'purpose' | 'goalId'
>;
export interface WorkItem {
  title: string;
  state: string;
  goalId?: string | null;
  taskId?: string;
  worker?: string;
}
type Notice = Pick<AttentionItem, 'title' | 'summary' | 'createdAt' | 'conversationId'> & {
  seen?: boolean;
};
export type Permission = RuntimePermission;
export type Media = { name: string; path: string; image: boolean; artifactId?: string };
export function extractMedia({
  text,
  attachments,
  conversationId,
}: {
  conversationId?: string;
  text: string;
  attachments?: ChatAttachmentView[];
}) {
  const items = new Map<string, Media>();
  for (const a of attachments ?? []) {
    const path = chatAttachmentContentPath(a.attachmentId);
    if (isChatMediaPath(path))
      items.set(path, {
        name: a.name,
        path,
        image: a.kind === 'image' || !!a.mimeType?.startsWith('image/'),
      });
  }
  const body = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, name, path) => {
    if (!isChatMediaPath(path)) return match;
    const artifact =
      /^\/v1\/(?:chat\/)?conversations\/([\w-]+)\/artifacts\/([\w-]+)\/preview$/.exec(path);
    if (artifact && conversationId && artifact[1] !== conversationId) return match;
    if (!artifact && !path.startsWith('/v1/chat/attachments/')) return match;
    if (!items.has(path))
      items.set(path, {
        name: name || 'Image',
        path,
        image: true,
        ...(artifact?.[2] && { artifactId: artifact[2] }),
      });
    return '';
  });
  return { text: body, items: [...items.values()] };
}
function mediaBlob(base64: string, type: string) {
  return new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], { type });
}
function attachmentClient({ raw }: ReturnType<Connection['forAgent']>) {
  const getMedia = (path: string, options?: { signal?: AbortSignal }) =>
    raw({ method: 'GET', path, responseType: 'base64' }, options);
  return {
    async read(path: string, signal?: AbortSignal) {
      if (isChatInlineImagePath(path)) {
        const { base64, mimeType } = await readChatInlineImage(path, getMedia, signal);
        return mediaBlob(base64, mimeType);
      }
      if (!isChatMediaPath(path) || !path.startsWith('/v1/chat/attachments/'))
        throw new Error('invalid_attachment');
      const r = await getMedia(path, signal ? { signal } : undefined);
      if (r.status !== 200 || typeof r.bodyBase64 !== 'string')
        throw new Error('attachment_http_' + r.status);
      return mediaBlob(r.bodyBase64, r.headers['content-type'] ?? 'application/octet-stream');
    },
    async upload(file: File) {
      const bodyBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const result = await raw({
        method: 'POST',
        path: chatAttachmentUploadPath(file.name),
        bodyBase64,
        headers: {
          'content-type': file.type || 'application/octet-stream',
        },
      });
      if (result.status < 200 || result.status >= 300)
        throw new Error('upload_http_' + result.status);
      const { attachmentId: id } = JSON.parse(result.bodyText ?? '{}') as ChatAttachmentView;
      if (!id) throw new Error('invalid_upload_response');
      return { name: file.name, id: String(id) };
    },
  };
}
export type Snapshot = Pick<
  ChatSnapshot,
  | 'conversationId'
  | 'profileId'
  | 'permission'
  | 'status'
  | 'canSend'
  | 'runId'
  | 'artifacts'
  | 'messages'
  | 'events'
>;
export function runDetails(chat: Snapshot) {
  const approvals = new Map<string, RuntimeApproval>(),
    steps = new Map<string, RunStep>();
  for (const { event: e, runId } of chat.events ?? []) {
    if (chat.runId && runId !== chat.runId) continue;
    if (e.type === 'approval_required' && chat.status === 'awaiting_approval')
      approvals.set(e.approvalRef, e.request);
    if (e.type === 'approval_resolved') approvals.delete(e.approvalRef);
    if (e.type === 'tool_started' || e.type === 'tool_completed') {
      const detail = e.type === 'tool_completed' ? e.output : e.input;
      steps.set(e.callId, {
        name: e.name,
        ...(detail !== undefined ? { detail } : {}),
        status:
          e.type === 'tool_completed' && e.failed
            ? 'failed'
            : e.type === 'tool_completed'
              ? 'done'
              : 'running',
      });
    }
  }
  return { approvals: [...approvals.values()], steps: [...steps.values()] };
}
export const decisions = { once: 'allow', always: 'allow-always', deny: 'deny' } satisfies Record<
  ApprovalDecision,
  RuntimeApprovalDecision
>;
export function runtime(connection: Connection, agentId: string) {
  const scoped = connection.forAgent(agentId);
  const chat = createChatClient(scoped);
  const ingestion = createIngestionClient(scoped);
  return {
    attachments: attachmentClient(scoped),
    readChatFile: chat.readChatFile,
    async conversations(): Promise<Conversation[]> {
      return (await chat.conversations()).items
        .filter((c) => !c.sidechatArchived)
        .sort((a, b) => Number(b.purpose === 'main') - Number(a.purpose === 'main'));
    },
    snapshot: (id: string): Promise<Snapshot> => chat.get(id, 40, { paged: true }),
    send: async (id: string, text: string, clientMessageId: string, attachmentIds?: string[]) => {
      await chat.send(
        id,
        text,
        clientMessageId,
        undefined,
        undefined,
        undefined,
        undefined,
        attachmentIds,
      );
    },
    interrupt: chat.interrupt,
    approve: (id: string, approvalId: string, decision: ApprovalDecision) =>
      chat.respondApproval(id, approvalId, decisions[decision]),
    permission: async (id: string, profileId: string, permission: Permission) => {
      await chat.selectRuntime(id, { profileId, permission });
    },
    async work(): Promise<(readonly WorkItem[])[]> {
      const [goals, tasks, pending] = await Promise.all([
        chat.goals(),
        chat.allTasks(),
        chat.pendingConfirmations(),
      ]);
      return [
        goals.items,
        tasks.items.filter((t) => t.state !== 'awaiting_confirmation'),
        pending.items,
      ];
    },
    async feed(): Promise<Notice[]> {
      const [notices, updates, activity] = await Promise.all([
        chat.notifications(),
        chat.goalUpdates(),
        ingestion.events({ limit: 50 }),
      ]);
      const events = activity.items.map(({ received: { event, receive_timestamp } }) => ({
        title: event.client.app,
        summary: typeof event.body === 'string' ? event.body : JSON.stringify(event.body),
        createdAt: receive_timestamp,
        conversationId: '',
        seen: true,
      }));
      return [
        ...notices.items,
        ...events,
        ...updates.items.map((u) => ({
          title: u.title,
          summary: u.content,
          createdAt: u.publishedAt,
          conversationId: u.conversationId,
          seen: true,
        })),
      ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    },
  };
}
export type Runtime = Omit<ReturnType<typeof runtime>, 'attachments' | 'readChatFile'> & {
  readChatFile?: ReturnType<typeof runtime>['readChatFile'];
  attachments?: ReturnType<typeof attachmentClient>;
};
