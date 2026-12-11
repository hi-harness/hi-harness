import { t } from '../../i18n/locale.js';

export const goalTemplates = {
  releases: {
    label: 'desktop.goal.template.releases',
    title: 'desktop.goal.template.releaseTitle',
    monitor: 'desktop.goal.template.releaseWatch',
    notify: 'desktop.goal.template.releaseNotify',
  },
  stars: {
    label: 'desktop.goal.template.stars',
    title: 'desktop.goal.template.starTitle',
    monitor: 'desktop.goal.template.starWatch',
    notify: 'desktop.goal.template.starNotify',
  },
} as const;

export type GoalTemplate = keyof typeof goalTemplates;

export function isPublicRepoName(value: string) {
  const [owner, name, extra] = value.split('/');
  return (
    extra === undefined &&
    !!owner &&
    owner.length <= 39 &&
    /^[a-z\d]+(?:-[a-z\d]+)*$/i.test(owner) &&
    !!name &&
    name.length <= 100 &&
    /^[a-z\d_.-]+$/i.test(name) &&
    name !== '.' &&
    name !== '..'
  );
}

export function goalTemplatePreview(template: GoalTemplate, repository: string) {
  const spec = goalTemplates[template];
  const repo = repository || t('desktop.goal.template.placeholder');
  const details = [
    [t('desktop.goal.template.monitor'), t(spec.monitor, { repo })],
    [t('desktop.goal.template.access'), t('desktop.goal.template.connection')],
    [t('desktop.goal.template.cadence'), t('desktop.goal.template.schedule')],
    [t('desktop.goal.template.notify'), t(spec.notify)],
  ] as const;
  const title = t(spec.title, { repo });
  return {
    details,
    title: title.length > 100 ? t(spec.label) : title,
    description: details.map(([, text]) => text).join('\n'),
  };
}
