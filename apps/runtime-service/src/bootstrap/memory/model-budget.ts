import {
  resolveModelMetadata,
  type RequestContext,
  type RuntimeModel,
} from '@hi-harness/contracts';
import {
  computeMemoryModelBudget,
  type MemoryGenerationModelRef,
} from '@hi-harness/memory/generation';
import {
  standardModelMetadata,
  type ConfiguredRuntimeHost,
  type createRuntimeModelSettings,
} from '@hi-harness/runtime';

function directVendor(endpoint: string, model: string) {
  const url = URL.parse(endpoint);
  if (!url || url.protocol !== 'https:') return;
  const path = url.origin + url.pathname.replace(/\/+$/, '');
  if (path === 'https://api.openai.com/v1/chat/completions') return 'openai';
  if (path === 'https://api.anthropic.com/v1/messages') return 'anthropic';
  for (const version of ['v1', 'v1beta']) {
    if (
      path ===
      'https://generativelanguage.googleapis.com/' +
        version +
        '/models/' +
        encodeURIComponent(model) +
        ':generateContent'
    )
      return 'google';
  }
}

function nativeVendor(kind: string | undefined, provider?: string) {
  const vendor =
    kind === 'codex'
      ? 'openai'
      : kind === 'claude-code'
        ? 'anthropic'
        : kind === 'gemini'
          ? 'google'
          : undefined;
  if (!provider || provider === vendor || provider === kind) return vendor;
}

/** Planning uses only stored public fields and the last scoped catalog. Never trigger discovery here. */
export function createMemoryBudgetResolver(
  settings: Pick<ReturnType<typeof createRuntimeModelSettings>, 'resolveMetadata'>,
  runtime: () => Pick<ConfiguredRuntimeHost, 'cachedModels' | 'list'> | undefined,
) {
  async function metadata(context: RequestContext, ref: MemoryGenerationModelRef) {
    if (ref.kind === 'settings') {
      if (!ref.settings.model) return resolveModelMetadata();
      return settings.resolveMetadata(context, { ...ref.settings, model: ref.settings.model });
    }
    if (ref.kind === 'direct') {
      const { endpoint, model } = ref.direct;
      return resolveModelMetadata({
        builtinCatalog: standardModelMetadata(directVendor(endpoint, model), model),
      });
    }
    const profile = ref.profile;
    const host = runtime();
    if (!profile || !host) return resolveModelMetadata();
    const kind = host.list(context).find((p) => p.profileId === profile.profileId)?.kind;
    if (!kind) return resolveModelMetadata();
    const cached = host.cachedModels(context, profile.profileId);
    const match = cached.find(
      (candidate: RuntimeModel) =>
        candidate.source === 'native' &&
        candidate.available !== false &&
        (profile.model ? candidate.id === profile.model : candidate.isDefault) &&
        candidate.provider === profile.provider,
    );
    const model = profile.model ?? match?.id;
    return resolveModelMetadata({
      liveCatalog: match,
      builtinCatalog: model
        ? standardModelMetadata(nativeVendor(kind, profile.provider), model)
        : undefined,
    });
  }
  return async (
    context: RequestContext,
    ref: MemoryGenerationModelRef,
    desiredOutputTokens = 8192,
  ) => {
    const resolved = await metadata(context, ref);
    return computeMemoryModelBudget({ ...resolved, desiredOutputTokens });
  };
}
