import { t } from '../../i18n/locale.js';
export const memoryTypeLabels = {
  observation: t('desktop.memory.fact'),
  experience: t('desktop.memory.experience'),
  reflection: t('desktop.memory.inference'),
  user: t('desktop.memory.preference'),
} as const;

export type MemoryTypeFilter = keyof typeof memoryTypeLabels | 'all';
export const memoryTypeOptions = Object.entries(memoryTypeLabels).map(([value, label]) => ({
  value,
  label,
}));
export const memoryTypeFilterOptions = [
  { value: 'all', label: t('desktop.memory.allTypes') },
  ...memoryTypeOptions,
];
