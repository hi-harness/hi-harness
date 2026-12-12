import type { Hub } from './hub-e2ee';
import type { ApprovalDecision, RunStep } from './ui/index';

export interface Agent {
  agentId: string;
  name: string;
}
export interface Conversation {
  conversationId: string;
  title: string;
  purpose?: 'main' | 'history' | 'goal';
  goalId?: string;
  sidechatArchived?: boolean;
}
export interface WorkItem {
  title: string;
  state: string;
  goalId?: string;
  taskId?: string;
  worker?: string;
}
export interface Notice {
  title: string;
  summary: string;
  conversationId: string;
  createdAt: string;
  seen?: boolean;
}
export interface Approval {
  id: string;
  kind: string;
  details: unknown;
}
export type Permission = 'ask' | 'auto' | 'full';

export interface Attachment {
  attachmentId?: string;
  name: string;
  kind?: string;
  mimeType?: string;
  sizeBytes?: number;
  contentPath?: string;
}
export type Media = { name: string; path: string; image: boolean };
const contentPath =
  /^\/v1\/chat\/(?:attachments\/[^/?#\s]+\/content|conversations\/[^/?#\s]+\/artifacts\/[^/?#\s]+\/preview)(?:\?[^#\s]*)?$/;
export function extractMedia({ text, attachments }: { text: string; attachments?: Attachment[] }) {
  const items = new Map<string, Media>();
  for (const a of attachments ?? []) {
    const path =
      a.contentPath ||
      (a.attachmentId
        ? '/v1/chat/attachments/' + encodeURIComponent(a.attachmentId) + '/content'
        : '');
    if (contentPath.test(path))
      items.set(path, {
        name: a.name,
        path,
        image: a.kind === 'image' || !!a.mimeType?.startsWith('image/'),
      });
  }
  const body = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, name, path) => {
    if (!contentPath.test(path)) return match;
    if (!items.has(path)) items.set(path, { name: name || 'Image', path, image: true });
    return '';
  });
  return { text: body, items: [...items.values()] };
}
function attachmentClient(hub: Hub, agentId: string) {
  const headers = { 'x-agent-id': agentId };
  return {
    async read(path: string, signal?: AbortSignal) {
      if (!contentPath.test(path)) throw new Error('invalid_attachment');
      const r = await hub.requestRaw(
        { method: 'GET', path, headers, responseType: 'base64' },
        signal,
      );
      if (r.status !== 200 || typeof r.bodyBase64 !== 'string')
        throw new Error('attachment_http_' + r.status);
      const bytes = Uint8Array.from(atob(r.bodyBase64), (c) => c.charCodeAt(0));
      return new Blob([bytes], { type: r.headers['content-type'] ?? 'application/octet-stream' });
    },
    async upload(file: File) {
      const bodyBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const result = await hub.requestRaw({
        method: 'POST',
        path: '/v1/chat/attachments',
        bodyBase64,
        headers: {
          ...headers,
          'x-attachment-name': encodeURIComponent(file.name),
          'content-type': file.type || 'application/octet-stream',
        },
      });
      if (result.status < 200 || result.status >= 300)
        throw new Error('upload_http_' + result.status);
      const data = JSON.parse(result.bodyText ?? '{}');
      const id = data.attachmentId ?? data.attachment?.attachmentId;
      if (!id) throw new Error('invalid_upload_response');
      return { name: file.name, id: String(id) };
    },
  };
}
export interface Snapshot {
  conversationId: string;
  profileId: string;
  permission?: Permission;
  status: string;
  canSend?: boolean;
  runId?: string;
  messages: {
    id: string;
    role: 'assistant' | 'user';
    text: string;
    attachments?: Attachment[];
    createdAt?: string;
  }[];
  events?: {
    runId: string;
    event: {
      type: string;
      approvalRef: string;
      request: Approval;
      callId: string;
      name: string;
      failed: boolean;
      input?: string;
      output?: string;
    };
  }[];
}
export function runDetails(chat: Snapshot) {
  const approvals = new Map<string, Approval>(),
    steps = new Map<string, RunStep>();
  for (const { event: e, runId } of chat.events ?? []) {
    if (chat.runId && runId !== chat.runId) continue;
    if (e.type === 'approval_required' && chat.status === 'awaiting_approval')
      approvals.set(e.approvalRef, e.request);
    if (e.type === 'approval_resolved') approvals.delete(e.approvalRef);
    if (e.type === 'tool_started' || e.type === 'tool_completed')
      steps.set(e.callId, {
        name: e.name,
        detail: e.output ?? e.input,
        status: e.failed ? 'failed' : e.type === 'tool_completed' ? 'done' : 'running',
      });
  }
  return { approvals: [...approvals.values()], steps: [...steps.values()] };
}
type Page<T> = { items: T[] };
type Activity = {
  received: { event: { client: { app: string }; body: unknown }; receive_timestamp: string };
};
type Update = { title: string; content: string; publishedAt: string; conversationId: string };
export const decisions = { once: 'allow', always: 'allow-always', deny: 'deny' };
export function runtime(hub: Hub, agentId: string) {
  const get = <T>(path: string, body?: unknown) => hub.request<T>('/v1/' + path, body, agentId);
  const chat = (id: string) => 'chat/conversations/' + encodeURIComponent(id);
  // The current Runtime exposes the catalog at /conversations and per-conversation commands.
  // Compact gateways expose /chat/conversations plus /chat/messages.
  let compact: boolean | undefined;
  const unsupported = (error: unknown) =>
    [403, 404, 405].includes((error as { status: number }).status);
  async function optionalPage<T>(path: string): Promise<Page<T>> {
    try {
      return await get<Page<T>>(path);
    } catch (e) {
      if (unsupported(e)) return { items: [] };
      throw e;
    }
  }
  return {
    attachments: attachmentClient(hub, agentId),
    async conversations() {
      let result: Page<Conversation> | Conversation[];
      if (compact === false) result = await get<Page<Conversation>>('conversations');
      else
        try {
          result = await get<Page<Conversation> | Conversation[]>('chat/conversations');
          compact = true;
        } catch (error) {
          if (!unsupported(error)) throw error;
          result = await get<Page<Conversation>>('conversations');
          compact = false;
        }
      return (Array.isArray(result) ? result : result.items)
        .filter((c) => !c.sidechatArchived)
        .sort((a, b) => Number(b.purpose === 'main') - Number(a.purpose === 'main'));
    },
    snapshot: (id: string) =>
      get<Snapshot>(compact ? 'chat/snapshot?conversationId=' + encodeURIComponent(id) : chat(id)),
    send: (id: string, text: string, clientMessageId: string, attachmentIds?: string[]) =>
      compact
        ? get('chat/messages', {
            conversationId: id,
            text,
            clientMessageId,
            ...(attachmentIds?.length ? { attachmentIds } : {}),
          })
        : get(chat(id) + '/messages', {
            text,
            clientMessageId,
            ...(attachmentIds?.length ? { attachmentIds } : {}),
          }),
    interrupt: (id: string) => get(chat(id) + '/interrupt', {}),
    approve: (id: string, approvalId: string, decision: ApprovalDecision) =>
      get(chat(id) + '/approvals', { approvalId, decision: decisions[decision] }),
    permission: (id: string, profileId: string, permission: Permission) =>
      get(chat(id) + '/runtime', { profileId, permission }),
    async work() {
      const [goals, tasks, pending] = await Promise.all(
        ['goals?limit=100', 'tasks?limit=100', 'tasks?limit=100&state=awaiting_confirmation'].map(
          (path) => get<Page<WorkItem>>(path),
        ),
      );
      return [
        goals!.items,
        tasks!.items.filter((t) => t.state !== 'awaiting_confirmation'),
        pending!.items,
      ];
    },
    async feed() {
      const [notices, updates, activity] = await Promise.all([
        get<Page<Notice>>('notifications'),
        optionalPage<Update>('goal-updates'),
        optionalPage<Activity>('events?limit=50'),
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
