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
  GoalSummary,
  GoalUpdate,
  Task,
  TaskConfirmationReply,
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
import type { ApprovalDecision, ApprovalRequest, RunStep } from './ui/index';
export type Agent = Pick<AgentView, 'agentId' | 'name'>;
export type Conversation = Pick<
  ConversationView,
  'conversationId' | 'title' | 'purpose' | 'goalId'
>;
export type GoalItem = Pick<GoalSummary, 'title' | 'state' | 'goalId' | 'description'>;
export type TaskItem = Pick<
  Task,
  | 'title'
  | 'state'
  | 'goalId'
  | 'conversationId'
  | 'taskId'
  | 'worker'
  | 'revision'
  | 'confirmation'
>;
type Work = [readonly GoalItem[], readonly TaskItem[], readonly TaskItem[]];
type Update = Pick<
  GoalUpdate,
  'updateId' | 'title' | 'content' | 'goalTitle' | 'conversationId' | 'publishedAt'
>;
type Notice = Pick<AttentionItem, 'title' | 'summary' | 'createdAt' | 'conversationId'> & {
  seen?: boolean;
};
export type Permission = RuntimePermission;
export type Media = { name: string; path: string; image: boolean };
export function extractMedia({
  text,
  attachments,
}: {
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
    if (!items.has(path)) items.set(path, { name: name || 'Image', path, image: true });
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
      if (!isChatMediaPath(path)) throw new Error('invalid_attachment');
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
  | 'messages'
  | 'events'
>;
export function approvalRequest({ kind, details }: RuntimeApproval): ApprovalRequest {
  // Only use the compact presentation if it preserves every detail of the request.
  if (
    kind === 'command' &&
    details &&
    typeof details === 'object' &&
    'command' in details &&
    typeof details.command === 'string' &&
    (details.cwd === undefined || typeof details.cwd === 'string') &&
    Object.keys(details).every((key) => key === 'command' || key === 'cwd')
  ) {
    return { type: 'shell_command', command: details.command, cwd: details.cwd ?? '' };
  }
  return { type: 'tool_call', tool: kind, parameters: JSON.stringify(details, null, 2) };
}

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
    async work(): Promise<Work> {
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
    async progress(): Promise<readonly Update[]> {
      return (await chat.goalUpdates()).items;
    },
    async confirmTask(taskId: string, reply: TaskConfirmationReply) {
      await chat.confirmTask(taskId, reply);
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
export type Runtime = Omit<ReturnType<typeof runtime>, 'attachments'> & {
  attachments?: ReturnType<typeof attachmentClient>;
};
