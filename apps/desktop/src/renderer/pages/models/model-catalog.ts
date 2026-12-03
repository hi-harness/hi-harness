import { t } from '../../i18n/locale.js';
import type { RuntimeModel, RuntimeModelSelection } from '@hh/contracts';

export const modelKey = (model: RuntimeModelSelection) =>
  model.configurationId ??
  JSON.stringify([model.accountProviderId ?? null, model.provider ?? null, model.id]);

export function modelSourceLabel(model: RuntimeModel) {
  if (model.source === 'native' && model.sourceName) return model.sourceName;
  if (model.source === 'native') return t('desktop.chat.nativeRuntimeModel');
  if (model.configurationId && !model.accountProviderId) return t('desktop.chat.customService');
  return model.sourceName ?? t('desktop.chat.customService');
}

export interface ModelCatalog {
  profileId: string;
  items: RuntimeModel[];
  error?: string;
}
