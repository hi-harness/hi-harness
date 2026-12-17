import {
  decisions,
  type Runtime,
  type Snapshot,
  type Conversation,
  type TaskItem,
} from './runtime';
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
        canSend: true,
        events: [],
        messages: [
          { createdAt: new Date().toISOString(), role: 'user', id: 'a', text: prompt },
          {
            createdAt: new Date().toISOString(),
            role: 'assistant',
            id: 'b',
            text: '### ' + c.title + '\n' + answer,
          },
        ],
      },
    ]),
  );
  const main = chats.get('main')!;
  main.status = 'awaiting_approval';
  main.events = [
    {
      runId: 'demo',
      event: {
        sequence: 1,
        nativeRunId: null,
        type: 'tool_completed',
        name: 'Read notes.md',
        callId: 'read',
        failed: false,
      },
    },
    {
      runId: 'demo',
      event: {
        sequence: 2,
        nativeRunId: null,
        type: 'approval_required',
        request: {
          id: '1',
          kind: 'command',
          source: 'native',
          scope: 'run',
          continuation: 'same-run',
          details: { command: 'pnpm test' },
        },
        approvalRef: '1',
      },
    },
  ];
  const review: TaskItem = {
    title: t('确认首页文案', 'Review homepage copy'),
    state: 'awaiting_confirmation',
    goalId: 'launch',
    conversationId: null,
    taskId: 'review',
    worker: 'agent',
    revision: 1,
    confirmation: {
      confirmationId: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      question: t('可以发布新的首页文案吗？', 'Is the new homepage copy ready to publish?'),
      context: t('文案已根据访谈反馈修改。', 'The text incorporates the interview feedback.'),
      recommendation: t(
        '沿用第一版标题，缩短正文。',
        'Keep the original title and use the shorter text.',
      ),
      nextAction: t('把文案交给设计师。', 'Send the copy to the designer.'),
    },
  };
  const layout: TaskItem = {
    title: t('适配移动端', 'Adapt mobile layout'),
    state: 'done',
    taskId: 'layout',
    worker: 'agent',
    revision: 1,
    goalId: 'launch',
    conversationId: null,
  };
  const save = (id: string, patch: Partial<Snapshot>) =>
    chats.set(id, { ...chats.get(id)!, ...patch });
  return {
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
          { createdAt: new Date().toISOString(), role: 'user', id: clientMessageId, text },
          {
            createdAt: new Date().toISOString(),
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
          {
            createdAt: new Date().toISOString(),
            role: 'assistant',
            id: 'decision',
            text: decisions[decision],
          },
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
        [
          {
            title: conversations[2]!.title,
            description: answer,
            state: 'active',
            goalId: 'launch',
          },
        ],
        review.confirmation ? [layout] : [review, layout],
        review.confirmation ? [review] : [],
      ];
    },
    async progress() {
      return [
        {
          updateId: 'layout',
          title: layout.title,
          content: answer,
          goalTitle: conversations[2]!.title,
          conversationId: 'goal',
          publishedAt: new Date().toISOString(),
        },
      ];
    },
    async confirmTask(_, reply) {
      review.state = reply.decision === 'approve' ? 'done' : 'in_progress';
      review.confirmation = null;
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
