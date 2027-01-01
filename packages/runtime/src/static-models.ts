import { ApplicationError, supportsDriverAuth } from '@hi-harness/contracts';
import { customModels, customCatalog, type CustomModel } from '@hi-harness/harness-adapter';
import type { RuntimeModelRegistry } from './api.js';

export function withStaticModels(
  registry: RuntimeModelRegistry | undefined,
  models: readonly CustomModel[],
): RuntimeModelRegistry {
  const entries = customModels(models);
  if (entries.some((m) => m.provider.startsWith('hh-user-')))
    throw new Error('Reserved configured model provider');
  return {
    ...(registry?.onChanged ? { onChanged: registry.onChanged } : {}),
    async list(context, target) {
      const allowed = entries.filter(
        (model) =>
          target.protocols.includes(model.protocol) && supportsDriverAuth(model, target.kind),
      );
      return [...customCatalog(allowed), ...((await registry?.list(context, target)) ?? [])];
    },
    async resolve(context, target, selection, conversationId, lifetime) {
      if (selection.configurationId || selection.accountProviderId) {
        if (!registry) throw new ApplicationError('unavailable', 'Model registry unavailable');
        return registry.resolve(context, target, selection, conversationId, lifetime);
      }
      const model = entries.find(
        (entry) =>
          entry.provider === selection.provider &&
          entry.id === selection.id &&
          target.protocols.includes(entry.protocol) &&
          supportsDriverAuth(entry, target.kind),
      );
      if (!model) throw new ApplicationError('forbidden', 'Static model unavailable');
      return { model: { ...model } };
    },
  };
}
