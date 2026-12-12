import { decisions, type Runtime, type Snapshot, type Conversation } from './runtime';
export function demo(t: (zh: string, en: string) => string): Runtime {
  const conversations: Conversation[] = [
    { conversationId: 'main', purpose: 'main', title: t('主聊', 'Main chat') },
    { conversationId: 'notes', purpose: 'history', title: t('访谈笔记', 'Interview notes') },
    {
      conversationId: 'goal',
      purpose: 'goal',
      title: t('发布新主页', 'Launch the homepage'),
      goalId: 'launch',
    },
  ];
  const prompt = t('帮我整理一下今天的进展。', 'What did we accomplish today?');
  const answer = t(
    '首页的移动端布局已经完成，访谈中有两条反馈值得跟进。',
    'The mobile layout is ready. Two items from the interviews need follow-up.',
  );
  const chats = new Map<string, Snapshot>(
    conversations.map((c) => [
      c.conversationId,
      {
        conversationId: c.conversationId,
        profileId: 'demo',
        permission: 'ask',
        status: 'idle',
        messages: [
          { role: 'user', id: 'a', text: prompt },
          { role: 'assistant', id: 'b', text: '### ' + c.title + '\n' + answer },
        ],
      },
    ]),
  );
  const main = chats.get('main')!;
  main.status = 'awaiting_approval';
  main.events = ['tool_completed', 'approval_required'].map((type) => ({
    runId: 'demo',
    event: {
      type,
      name: 'Read notes.md',
      callId: 'read',
      failed: false,
      request: { id: '1', kind: 'command', details: { command: 'pnpm test' } },
      approvalRef: '1',
    },
  }));
  const save = (id: string, patch: Partial<Snapshot>) =>
    chats.set(id, { ...chats.get(id)!, ...patch });
  return {
    attachments: undefined,
    async conversations() {
      return conversations;
    },
    async snapshot(id) {
      return chats.get(id)!;
    },
    async send(id, text, clientMessageId) {
      const chat = chats.get(id)!;
      save(id, {
        messages: [
          ...chat.messages,
          { role: 'user', id: clientMessageId, text },
          {
            role: 'assistant',
            id: clientMessageId + '-reply',
            text: t('已收到。这是离线演示回复。', 'Received. This is an offline demo reply.'),
          },
        ],
      });
    },
    async approve(id, _, decision) {
      save(id, {
        status: 'idle',
        messages: [
          ...chats.get(id)!.messages,
          { role: 'assistant', id: 'decision', text: decisions[decision] },
        ],
      });
    },
    async interrupt(id) {
      save(id, { status: 'cancelled' });
    },
    async permission(id, _, permission) {
      save(id, { permission });
    },
    async work() {
      return [
        [{ title: conversations[2]!.title, state: 'active', goalId: 'launch' }],
        [{ title: t('适配移动端', 'Adapt mobile layout'), state: 'done' }],
        [{ title: t('确认首页文案', 'Review homepage copy'), state: 'awaiting_confirmation' }],
      ];
    },
    async feed() {
      return conversations.map((c) => ({
        title: c.title,
        summary: answer,
        conversationId: c.conversationId,
        createdAt: new Date().toISOString(),
      }));
    },
  };
}
