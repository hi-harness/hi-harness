import { SourceConversationSchema, type EventRecord } from '@hi-harness/contracts';

const keys = ['task_id', 'order_id', 'process_instance_id', 'calendar_event_id'] as const;
const id = (value: unknown) =>
  typeof value === 'string' && value.trim() && value.length <= 512
    ? value
    : Number.isSafeInteger(value)
      ? String(value)
      : undefined;

// Only channel metadata may link two events. A quote or a project name in the
// body can refer to an entirely different task.
export function origin(record: EventRecord) {
  const { app, detail } = record.received.event.client;
  const chat = SourceConversationSchema.optional().safeParse(detail.source_conversation);
  if (!chat.success) return;
  const connectionId = id(detail.connection_id);
  const room = id(detail.source_conversation_id);
  const c = chat.data;
  if (
    (detail.source_conversation_id !== undefined && !room) ||
    (c &&
      (c.app !== app ||
        (c.connectionId && c.connectionId !== connectionId) ||
        (room && c.id !== room)))
  )
    return;
  const messages = c?.messages ?? [];
  const mixed = messages.length > 1;
  const conversationId = room ?? c?.id;
  const senderId = !mixed && id(detail.sender_id);
  const pluginId = id(detail.plugin_id);
  return {
    source: {
      app,
      ...(connectionId && { connectionId }),
      ...(pluginId && { pluginId }),
      ...(conversationId && { conversationId }),
    },
    display: { ...(conversationId && { conversationId }), ...(senderId && { senderId }) },
    message: messages[0],
    mixed,
    detail: detail as Record<string, unknown>,
  };
}
type Origin = NonNullable<ReturnType<typeof origin>>;
export function canFollow(a: Origin) {
  return (
    !!a.source.connectionId && (!!a.source.conversationId || keys.some((k) => id(a.detail[k])))
  );
}
export function relation(a: Origin, b: Origin) {
  const s = a.source,
    t = b.source;
  if (
    s.app !== t.app ||
    s.connectionId !== t.connectionId ||
    s.pluginId !== t.pluginId ||
    s.conversationId !== t.conversationId
  )
    return;
  const uncertain = s.conversationId ? 'unverified' : undefined;

  let match: (typeof keys)[number] | undefined;
  for (const key of [...keys, 'project_id', 'calendar_id']) {
    const x = id(a.detail[key]),
      y = id(b.detail[key]);
    if (x && y && x !== y) return;
  }
  if (a.mixed || b.mixed) return uncertain;
  for (const key of keys) {
    const value = id(a.detail[key]);
    if (value && value === id(b.detail[key])) {
      match = key;
      break;
    }
  }
  const x = a.message,
    y = b.message;
  if (s.conversationId && x && y) {
    if (x.threadId && y.threadId && x.threadId !== y.threadId) return;
    if (
      y.rootMessageId &&
      y.rootMessageId !== x.id &&
      y.rootMessageId !== (x.rootMessageId ?? x.id)
    )
      return;
    if (y.rootMessageId === x.id || id(b.detail.parent_message_id) === x.id)
      return match ?? 'reply';
    if (y.rootMessageId || (x.threadId && x.threadId === y.threadId)) return match ?? 'thread';
  }
  return match ?? uncertain;
}
