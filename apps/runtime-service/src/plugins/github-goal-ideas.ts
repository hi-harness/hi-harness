import type { IdeaDefinition } from '@hi-harness/contracts';

function previewZh(monitor: string, notify: string): [string, string][] {
  return [
    ['监测内容', monitor],
    ['所需连接', '只读访问公开的 GitHub 数据，无需连接个人账号。'],
    ['检查时间', '确认目标后，每天当地时间 09:00 检查一次。'],
    ['通知条件', notify],
  ];
}

function previewEn(monitor: string, notify: string): [string, string][] {
  return [
    ['Monitor', monitor],
    ['Connection', 'Read public GitHub data. No personal account connection is required.'],
    ['Schedule', 'Once daily at 09:00 local time after the goal is confirmed.'],
    ['Notify me', notify],
  ];
}

export const githubGoalIdeas = [
  {
    id: 'github-releases',
    form: 'github-goal',
    group: 'projects',
    placements: ['ideas', 'starters'],
    order: 106,
    icon: 'bell',
    defaultLocale: 'zh-CN',
    copy: {
      title: '跟踪 GitHub 发行版',
      description: '公开仓库发布新正式版时，收到版本号和发行说明链接。',
      includes: previewZh(
        '跟踪 {repo} 新发布的正式版本，排除预发布版。',
        '首次检查建立基线。之后仅在发现新发行版时通知，附上版本号和发行说明链接。',
      ),
    },
    translations: {
      en: {
        title: 'Follow GitHub releases',
        description:
          'Get the tag and release notes when a public repository ships a stable release.',
        includes: previewEn(
          'Watch for new stable releases of {repo}, excluding prereleases.',
          'Use the first check as a baseline. Notify only for new releases, with the tag and a link to the release notes.',
        ),
      },
    },
  },
  {
    id: 'github-stars',
    form: 'github-goal',
    group: 'projects',
    placements: ['ideas', 'starters'],
    order: 107,
    icon: 'progress-feed',
    defaultLocale: 'zh-CN',
    copy: {
      title: '跟踪 GitHub 星标里程碑',
      description: '公开仓库每达到一个新的百星里程碑时，收到最新星标数。',
      includes: previewZh(
        '跟踪 {repo} 的公开星标数，每 100 个星标为一个里程碑。',
        '首次检查建立基线。达到新的百星里程碑时通知一次，附上最新星标数。回落或再次达到旧里程碑时不通知。',
      ),
    },
    translations: {
      en: {
        title: 'Track GitHub star milestones',
        description: 'Get an update when a public repository reaches a new multiple of 100 stars.',
        includes: previewEn(
          'Track the public star count of {repo} in milestones of 100 stars.',
          'Use the first check as a baseline. Notify once when the count reaches a new all-time hundred-star milestone, with the current count. Stay quiet on decreases or no change.',
        ),
      },
    },
  },
] satisfies IdeaDefinition[];
