import { desktopLanguage } from './locale.js';

export type SidechatEmptyKind = 'chats' | 'search' | 'runtime' | 'archived';

const copy = {
  'zh-CN': {
    chats: { title: '暂无旁聊会话', description: '点击 + 新建会话' },
    search: { title: '未找到匹配会话', description: '换个关键词试试' },
    runtime: { title: '未配置 Runtime' },
    archived: { title: '暂无归档会话', description: '归档会话会显示在这里' },
  },
  en: {
    chats: { title: 'No side chats yet', description: 'Use + to start a chat' },
    search: { title: 'No matching chats', description: 'Try another keyword' },
    runtime: { title: 'No runtime configured' },
    archived: { title: 'No archived chats', description: 'Archived chats appear here' },
  },
} as const;

export function sidechatEmptyCopy<Kind extends SidechatEmptyKind>(kind: Kind) {
  return copy[desktopLanguage()][kind];
}
