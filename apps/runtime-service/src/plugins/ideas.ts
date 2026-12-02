import { z } from 'zod';
import { ApplicationError, type IdeaDefinition } from '@hh/contracts';
import { createPromptService } from '@hh/prompts';
import type { PluginRegistration } from '@hh/plugin-sdk';
const definitions = [
  {
    id: 'meetings',
    placements: ['ideas', 'inspiration', 'starters'],
    order: 10,
    icon: 'calendar',
    defaultLocale: 'zh-CN',
    copy: {
      title: '跟进我的例会',
      description: '把例会的会前准备、会后结论和后续约定放在一起，接着跟进。',
      includes: [
        ['会前材料', '整理进展、待讨论的问题和需要补充的信息。'],
        ['会后跟进', '记录结论与约定，把未完成的事项带到下一次。'],
      ],
      how: '告诉我想跟进的例会，补充日程、纪要或相关资料。我们先明确关注范围，再一起决定什么时候整理、什么变化需要提醒你。',
      starterTitle: '持续准备一组例会',
    },
    translations: {
      en: {
        title: 'Follow my recurring meetings',
        description: 'Keep meeting preparation, decisions, and next steps together.',
        includes: [
          ['Meeting preparation', 'Gather progress, discussion topics, and missing information.'],
          [
            'Meeting follow-up',
            'Record decisions and agreements, and carry open items to the next meeting.',
          ],
        ],
        how: 'Share the meeting, schedule, notes, or related materials. We’ll choose what to track, when to summarize, and which changes warrant a reminder.',
        starterTitle: 'Prepare a recurring meeting',
      },
    },
  },
  {
    id: 'messages',
    placements: ['ideas', 'inspiration', 'starters'],
    order: 20,
    icon: 'chat',
    defaultLocale: 'zh-CN',
    copy: {
      title: '跟进消息里的事',
      description: '把消息里还没结束的事接着跟下去，及时整理反馈与下一步。',
      includes: [
        ['当前进展', '整理已经确认的事实、收到的反馈和待回复的问题。'],
        ['后续变化', '收到新消息后，核对事情是否有了结果。'],
      ],
      how: '贴上相关消息或说清楚要跟进的事。我们先确认关注谁的反馈、什么算完成，以及你希望什么时候收到提醒。',
      starterTitle: '跟进我等着的回复',
    },
    translations: {
      en: {
        title: 'Follow up on messages',
        description: 'Track open threads and keep feedback and next steps up to date.',
        includes: [
          [
            'Current progress',
            'Collect confirmed facts, feedback, and questions awaiting a reply.',
          ],
          ['Later updates', 'Check whether new messages resolve the open issue.'],
        ],
        how: 'Paste the relevant messages or describe what to follow. We’ll agree whose feedback matters, what counts as complete, and when to notify you.',
        starterTitle: 'Follow up on replies I’m waiting for',
      },
    },
  },
  {
    id: 'documents',
    placements: ['ideas', 'inspiration'],
    order: 30,
    icon: 'file',
    defaultLocale: 'zh-CN',
    copy: {
      title: '跟进文档里的讨论',
      description: '围绕一份文档持续整理讨论与修订，让待确认的问题逐步有结论。',
      includes: [
        ['讨论摘要', '梳理意见、分歧和需要确认的问题。'],
        ['修订进展', '结合新版本或补充资料，核对问题是否解决。'],
      ],
      how: '提供文档或相关讨论，告诉我最关心的部分。我们先确认可用资料和跟进范围，再约定如何更新。',
    },
    translations: {
      en: {
        title: 'Follow document discussions',
        description:
          'Track discussions and revisions for a document until open questions are resolved.',
        includes: [
          ['Discussion summary', 'Summarize feedback, disagreements, and open questions.'],
          [
            'Revision progress',
            'Use new versions or added material to check which issues have been resolved.',
          ],
        ],
        how: 'Share the document or related discussion and tell me which parts matter most. We’ll confirm the available materials, scope, and how to share updates.',
      },
    },
  },
  {
    id: 'todos',
    placements: ['ideas', 'inspiration'],
    order: 40,
    icon: 'check',
    defaultLocale: 'zh-CN',
    copy: {
      title: '跟进 IM 待办',
      description: '围绕一项待办，串起相关资料、反馈与下一步，持续推进到结果明确。',
      includes: [
        ['推进记录', '整理已有材料、当前进展和阻塞。'],
        ['结果核对', '跟进缺失信息，核对是否达到完成条件。'],
      ],
      how: '描述待办、截止时间和你期待的结果。我们先明确推进方式；原待办中的状态由你决定何时更新。',
    },
    translations: {
      en: {
        title: 'Follow messaging to-dos',
        description:
          'Gather materials, feedback, and next steps for a to-do and track it to completion.',
        includes: [
          ['Progress log', 'Gather existing materials, progress, and blockers.'],
          [
            'Completion check',
            'Follow up on missing information and check the completion criteria.',
          ],
        ],
        how: 'Describe the to-do, deadline, and expected result. We’ll agree how to track it. You decide when to update the original to-do.',
      },
    },
  },
  {
    id: 'inspection',
    placements: ['ideas', 'inspiration'],
    order: 60,
    icon: 'clock',
    defaultLocale: 'zh-CN',
    copy: {
      title: '日常巡检',
      description: '定期检查你关心的内容，正常时留下记录，有异常再提醒。',
      includes: [
        ['检查记录', '按约定频率，记录检查结果和依据。'],
        ['异常提醒', '发现变化时说明问题、影响与建议下一步。'],
      ],
      how: '告诉我要检查什么、多久检查一次，以及什么情况算异常。我们先确认是否具备检查条件，再约定通知方式。',
    },
    translations: {
      en: {
        title: 'Routine checks',
        description:
          'Check what matters to you on a schedule, log normal results, and flag exceptions.',
        includes: [
          ['Check log', 'Record check results and supporting evidence on the agreed schedule.'],
          [
            'Exception alerts',
            'When something changes, summarize the issue, its impact, and a suggested next step.',
          ],
        ],
        how: 'Tell me what to check, how often, and what counts as an exception. We’ll confirm the checks are possible and agree how to notify you.',
      },
    },
  },
  {
    id: 'discover',
    placements: ['ideas', 'inspiration'],
    order: 70,
    icon: 'ideas',
    defaultLocale: 'zh-CN',
    copy: {
      title: '还有什么值得跟进？',
      description: '说说最近的工作，一起找找可以交给 hi harness 的事。',
      includes: [
        [
          '值得关注的事',
          '从反复查看、等待反馈和持续准备的工作里，找到可以交给 hi harness 跟进的事。',
        ],
        ['适合你的跟进方式', '一起明确想看到的结果，以及什么时候需要提醒。'],
      ],
      how: '从你最近关心的一件事聊起。我会结合你补充的背景提出建议，你再决定要跟进什么。',
    },
    translations: {
      en: {
        title: 'What else could I follow up on?',
        description: 'Tell me about your work so we can find what hi can follow up on.',
        includes: [
          [
            'What’s worth tracking',
            'Find repeat checks, pending replies, and ongoing preparation that hi can follow up on.',
          ],
          ['A follow-up plan', 'Agree on the result you want and when reminders would help.'],
        ],
        how: 'Start with something on your mind. I’ll suggest ways to follow up based on what you share, and you can choose what to track.',
      },
    },
  },
] satisfies IdeaDefinition[];
const goalFields = z.strictObject({
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(1600),
});
export const builtInIdeas = (prompts = createPromptService()): PluginRegistration => ({
  staticConfiguration: { enabled: true },
  grants: ['ideas:register'],
  definition: {
    manifest: {
      id: 'hh-ideas',
      kind: 'extension',
      version: '1.0.0',
      contractVersion: 1,
      implementation: 'implemented',
      name: 'hi harness Ideas',
      capabilities: ['ideas:register'],
    },
    async create(api) {
      for (const definition of definitions) {
        api.ideas.register(definition, async (_context, selection) => {
          if (!z.strictObject({}).safeParse(selection).success)
            throw new ApplicationError('invalid_request', 'Unexpected idea selection');
          const version = ['meetings', 'documents'].includes(definition.id) ? '1.1.0' : '1.0.0';
          return {
            draft: (
              await prompts.render({ id: 'ideas.' + definition.id, version, variables: {} })
            ).text.trim(),
          };
        });
      }
      api.ideas.register(
        {
          id: 'goal',
          form: 'goal',
          placements: ['create'],
          order: 0,
          icon: 'plus',
          defaultLocale: 'zh-CN',
          copy: { title: '创建目标', description: '填写目标和希望获得的帮助。' },
          translations: {
            en: { title: 'Create goal', description: 'Describe your goal and the help you need.' },
          },
        },
        async (_context, selection) => {
          const parsed = goalFields.safeParse(selection);
          if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid goal draft');
          return {
            draft: (
              await prompts.render({
                id: 'goal.draft-create',
                version: '1.0.0',
                variables: parsed.data,
              })
            ).text.trim(),
          };
        },
      );
    },
  },
});
