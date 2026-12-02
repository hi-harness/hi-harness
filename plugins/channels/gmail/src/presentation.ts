import type { ChannelPresentation } from '@hh/contracts';

export const presentation = {
  name: 'Gmail',
  description: '邮件与回复',
  summary: '让 hi harness 关注新邮件，并按你的要求查找邮件或发送回复。',
  logo:
    'data:image/svg+xml,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 28"><path fill="#4285f4" d="M2 4h5v22H2z"/><path fill="#34a853" d="M25 4h5v22h-5z"/><path fill="#ea4335" d="M2 3h5l9 8 9-8h5v7L16 21 2 10z"/><path fill="#fbbc04" d="M25 3h3a2 2 0 0 1 2 2v5l-5 4z"/></svg>',
    ),
  sources: [{ id: 'gmail', name: '收件箱', icon: 'mail' }],
  abilities: ['查找和阅读邮件', '按你的要求发送邮件'],
  permissions: ['读取邮件', '发送邮件'],
  localization: {
    defaultLocale: 'zh-CN',
    translations: {
      en: {
        description: 'Email and replies',
        summary: 'Let hi harness follow new mail, find messages, and send replies when you ask.',
        sourceNames: { gmail: 'Inbox' },
        abilities: ['Find and read email', 'Send email when you ask'],
        permissions: ['Read email', 'Send email'],
      },
    },
  },
} as const satisfies ChannelPresentation;
