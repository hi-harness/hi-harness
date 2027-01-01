import {
  assertFreeModelId,
  createConfiguredProviders,
  detachModelReferences,
  getConfiguredModel,
} from './model-providers.js';
import {
  boundedJson,
  completionRequest,
  completionText,
  modelFetch,
  modelHeaders,
  verifyProtocolProbe,
} from './model-transport.js';
import { standardModelMetadata } from './model-standard-catalog.js';
import {
  modelMetadataSchema,
  resolveModelMetadata,
  type ModelMetadata,
  type LegacyRuntimeModelProtocol,
  type AccountModelProtocol,
  type ResolvedModelMetadata,
  type ConfiguredModelSettings,
} from '@hi-harness/contracts';
import {
  captureModelPrompt,
  captureModelResponse,
  modelPromptFields,
  type ModelUsageService,
} from '@hi-harness/model-usage';
import { createHash, randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  ApplicationError,
  dataScopeKey,
  parseModelCatalog,
  requireInferenceModel,
  type OutputService,
  type RequestContext,
  type SidechatTitleSettings,
  type RuntimeModel,
  type RuntimeModelConfiguration,
  type RuntimeModelSelection,
  type RuntimeModelSettings,
} from '@hi-harness/contracts';
import type { StorageService, StorageTransaction, StoredRecord } from '@hi-harness/storage';
import { createScopedSecretStore, type SecretStore } from '@hi-harness/credentials';
import { createLogger } from '@hi-harness/observability';
import type { AccountModelProvider } from '@hi-harness/plugin-sdk';
import { observeModelCall } from './model-call-receipt.js';
import type {
  AfterModelDetach,
  DetachConversationModels,
  RuntimeModelTarget,
  RuntimeModelRegistry,
  ModelChangeListener,
  ModelBindingSnapshot,
} from './api.js';

const modelLog = createLogger('runtime-models');
const collection = 'runtime-model-configurations';
const titleCollection = 'sidechat-title-settings';
export const managedModelProviderPrefix = 'hh-user-';
const text = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const openAiUrl = 'https://api.openai.com/v1';
const usesOpenAi = (baseUrl?: string) => baseUrl?.replace(/\/+$/, '') === openAiUrl;
const credentialSchema = z.union([
  z.strictObject({
    apiKey: z
      .string()
      .trim()
      .min(1)
      .max(16384)
      .regex(/^[!-~]+$/),
  }),
  z.strictObject({ configurationId: z.uuid() }),
]);
const isGptModel = (id: string) =>
  /^(?:ft:)?(?:chatgpt-|gpt-)/i.test(id) &&
  !/(?:^|-)(?:image|audio|realtime|transcribe|tts|instruct|search)(?:-|:|$)/i.test(id);
const inputSchema = z.strictObject({
  id: z.string().uuid(),
  expectedRevision: z.number().int().positive().nullable(),
  name: text,
  model: text,
  protocol: z.enum(['responses', 'chat-completions']),
  baseUrl: z.url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const u = new URL(value);
    return (
      ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash
    );
  }),
  apiKey: z.string().min(1).max(16384).nullable().optional(),
  contextWindow: z.int().positive().nullish(),
  metadataOverrides: modelMetadataSchema.nullish(),
  maxOutputTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});
type Saved = {
  principalId: string;
  name: string;
  model: string;
  protocol: LegacyRuntimeModelProtocol;
  baseUrl?: string;
  accountProviderId?: string;
  secretRef?: string;
  retiredSecretRefs?: string[];
  maxOutputTokens?: number;
  contextWindow?: number;
  metadataOverrides?: ModelMetadata;
};
type InferenceReference = Pick<RuntimeModelSelection, 'configurationId' | 'accountProviderId'> & {
  originProfileId?: string;
  model: string;
};
const safe = (row: StoredRecord<Saved>): RuntimeModelConfiguration => ({
  id: row.id,
  revision: row.revision,
  name: row.value.name,
  model: row.value.model,
  protocol: row.value.protocol,
  ...(row.value.baseUrl ? { baseUrl: row.value.baseUrl } : {}),
  ...(row.value.accountProviderId ? { accountProviderId: row.value.accountProviderId } : {}),
  ...(row.value.maxOutputTokens !== undefined
    ? { maxOutputTokens: row.value.maxOutputTokens }
    : {}),
  ...(row.value.contextWindow && { contextWindow: row.value.contextWindow }),
  ...(row.value.metadataOverrides && { metadataOverrides: row.value.metadataOverrides }),
  hasApiKey: Boolean(row.value.secretRef),
});
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function protocolsFor(provider: AccountModelProvider, kind: string) {
  return Object.hasOwn(provider.runtimes, kind) ? provider.runtimes[kind] : undefined;
}

export function createSidechatTitleSettings(
  storage: StorageService,
  catalog: OutputService['reviewModels'],
) {
  return async (
    context: RequestContext,
    update?: SidechatTitleSettings,
  ): Promise<SidechatTitleSettings> => {
    if (update?.model)
      requireInferenceModel(
        await catalog(context),
        update.model,
        'Side chat title model unavailable',
      );
    return storage.transaction(context, async (tx) => {
      const row = await tx.get<SidechatTitleSettings>(titleCollection, context.principalId);
      if (!update) return row?.value ?? { model: null };
      // A saved configuration can change between catalog discovery and this write.
      if (update.model && 'configurationId' in update.model) {
        const config = await getConfiguredModel(tx, context, update.model.configurationId).catch(
          (error) => {
            if (error instanceof ApplicationError && error.code === 'not_found') return null;
            throw error;
          },
        );
        if (config?.model !== update.model.model)
          throw new ApplicationError('invalid_request', 'Side chat title model unavailable');
      }
      if (update.model)
        await tx.put(titleCollection, {
          id: context.principalId,
          expectedRevision: row?.revision ?? null,
          value: update,
        });
      else if (row) await tx.delete(titleCollection, context.principalId);
      return update;
    });
  };
}

/** Product settings and private model transport. Never imports a vendor implementation. */
export function createRuntimeModelSettings(options: {
  storage: StorageService;
  secrets: SecretStore;
  providers: readonly AccountModelProvider[];
  modelUsage?: Pick<ModelUsageService, 'capturePrompt' | 'recordCall' | 'isPromptRetentionEnabled'>;
  detachConversationModels?: DetachConversationModels | undefined;
  modelTarget?(context: RequestContext, profileId: string): RuntimeModelTarget | undefined;
  assertUnused?(context: RequestContext, id: string): Promise<void>;
  assertModelsUnused?(context: RequestContext, ids: readonly string[]): Promise<void>;
  pluginCatalogs?: readonly import('@hi-harness/plugin-sdk').InstalledModelCatalog[];
  shared?: boolean;
  authorizeOrigin?(
    context: RequestContext,
    profileId: string,
    ref: RuntimeModelSelection,
  ): Promise<void>;
}) {
  const providers = new Map(options.providers.map((p) => [p.id, p]));
  if (providers.size !== options.providers.length)
    throw new Error('duplicate_account_model_provider');
  const secretStore = (context: RequestContext) =>
    createScopedSecretStore(options.secrets, context, 'runtime-models', 'settings');
  const shared = options.shared ?? false;
  const listeners = new Set<ModelChangeListener>();
  async function changed(
    context: RequestContext,
    ids: readonly string[],
    snapshot?: ModelBindingSnapshot,
  ) {
    await Promise.all(
      [...listeners].map(async (listener) => {
        try {
          await listener(context, ids, snapshot);
        } catch {
          modelLog.warn('model_change_listener_failed', { count: ids.length });
        }
      }),
    );
  }
  const deleting = new Set<string>();
  const temporary = new Map<string, number>();
  const scopedId = (context: RequestContext, id: string) =>
    JSON.stringify([dataScopeKey(context.scope), context.principalId, id]);
  function retain(context: RequestContext, id: string) {
    const key = scopedId(context, id);
    if (deleting.has(key)) throw new ApplicationError('conflict', 'Model is being removed');
    temporary.set(key, (temporary.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = temporary.get(key)! - 1;
      if (count) temporary.set(key, count);
      else temporary.delete(key);
    };
  }
  async function assertModelsUnused(context: RequestContext, ids: readonly string[]) {
    if (ids.some((id) => temporary.has(scopedId(context, id))))
      throw new ApplicationError('conflict', 'Model is in use');
    if (options.assertModelsUnused) await options.assertModelsUnused(context, ids);
    else for (const id of ids) await options.assertUnused?.(context, id);
  }
  async function writeModels<T>(
    context: RequestContext,
    ids: readonly string[],
    write: (tx: StorageTransaction) => Promise<T>,
  ) {
    const keys = ids.map((id) => scopedId(context, id));
    if (keys.some((key) => deleting.has(key)))
      throw new ApplicationError('conflict', 'Model is being removed');
    for (const key of keys) deleting.add(key);
    try {
      if (ids.length) await assertModelsUnused(context, ids);
      return await options.storage.transaction(context, write);
    } finally {
      for (const key of keys) deleting.delete(key);
    }
  }
  async function afterDetach(callback: AfterModelDetach | undefined) {
    try {
      await callback?.();
    } catch (error) {
      modelLog.warn('model_fallback_failed', {
        reason: error instanceof ApplicationError ? error.code : 'unavailable',
        count: error instanceof AggregateError ? error.errors.length : 1,
      });
    }
  }
  const configured = createConfiguredProviders({
    storage: options.storage,
    shared,
    secretStore,
    writeModels,
    afterDetach,
    get detachConversationModels() {
      return options.detachConversationModels;
    },
    ...(options.modelTarget && { modelTarget: options.modelTarget }),
    changed,
    pluginCatalogs: options.pluginCatalogs,
  });
  function legacyMetadata(value: Saved) {
    return resolveModelMetadata({
      userOverride: {
        ...value.metadataOverrides,
        ...(value.contextWindow ? { contextWindow: value.contextWindow } : {}),
      },
      builtinCatalog: usesOpenAi(value.baseUrl)
        ? standardModelMetadata('openai', value.model)
        : undefined,
    });
  }
  const cachedAccounts = new Map<string, Map<string, ModelMetadata>>();
  const accountCatalogKey = (context: RequestContext, id: string, protocol: AccountModelProtocol) =>
    scopedId(context, JSON.stringify([id, protocol]));
  function accountMetadata(model: RuntimeModel) {
    const { sources: _sources, ...metadata } = resolveModelMetadata({ liveCatalog: model });
    return metadata;
  }
  async function accountModels(
    context: RequestContext,
    source: AccountModelProvider,
    protocol?: AccountModelProtocol,
  ) {
    const models = (await source.models(context, protocol)).map(
      ({ isDefault: _default, ...model }) => model,
    );
    if (protocol) {
      const catalog = new Map<string, ModelMetadata>();
      for (const model of models) catalog.set(model.id, accountMetadata(model));
      cachedAccounts.set(accountCatalogKey(context, source.id, protocol), catalog);
    }
    return models;
  }
  async function* accountCatalogs(
    context: RequestContext,
    source: AccountModelProvider,
    target: import('./api.js').RuntimeModelTarget,
  ) {
    for (const protocol of protocolsFor(source, target.kind) ?? []) {
      if (!target.protocols.includes(protocol)) continue;
      try {
        yield { protocol, models: await accountModels(context, source, protocol) };
      } catch (error) {
        modelLog.warn('account_model_catalog_unavailable', {
          providerId: source.id,
          protocol,
          reason: error instanceof ApplicationError ? error.code : 'unavailable',
        });
      }
    }
  }
  const scopedRecords = async (context: RequestContext, tx: StorageTransaction) => {
    const rows: StoredRecord<Saved>[] = [];
    let cursor: string | undefined;
    do {
      const page = await tx.list<Saved>(collection, { limit: 100, ...(cursor ? { cursor } : {}) });
      rows.push(...page.items.filter((row) => row.value.principalId === context.principalId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return rows;
  };
  const records = (context: RequestContext) =>
    options.storage.transaction(context, (tx) => scopedRecords(context, tx));
  async function get(context: RequestContext, id: string) {
    const row = await options.storage.transaction(context, (tx) => tx.get<Saved>(collection, id));
    if (!row || row.value.principalId !== context.principalId)
      throw new ApplicationError('not_found', 'Model configuration not found');
    return row;
  }
  function reference(context: RequestContext, row: StoredRecord<Saved>): RuntimeModelSelection {
    return {
      id: row.value.model,
      provider:
        managedModelProviderPrefix +
        digest([dataScopeKey(context.scope), context.principalId, row.id, row.revision]).slice(
          0,
          32,
        ),
      configurationId: row.id,
    };
  }
  function accountReference(
    context: RequestContext,
    accountProviderId: string,
    id: string,
  ): RuntimeModelSelection {
    return {
      id,
      accountProviderId,
      provider:
        managedModelProviderPrefix +
        digest([dataScopeKey(context.scope), context.principalId, accountProviderId, id]).slice(
          0,
          32,
        ),
    };
  }
  const provider = (id: string) => {
    const result = providers.get(id);
    if (!result) throw new ApplicationError('not_found', 'Account model provider is unavailable');
    return result;
  };
  async function available(context: RequestContext, row: Saved, protocol?: Saved['protocol']) {
    if (!row.accountProviderId) return undefined;
    const found = (await accountModels(context, provider(row.accountProviderId), protocol)).find(
      (m) => m.id === row.model,
    );
    if (!found || found.available === false)
      throw new ApplicationError(
        'forbidden',
        found?.unavailableReason ?? 'Account model is unavailable',
      );
    return found;
  }
  const compatible = (target: import('./api.js').RuntimeModelTarget, row: Saved) =>
    target.protocols.includes(row.protocol) &&
    (!row.accountProviderId ||
      protocolsFor(provider(row.accountProviderId), target.kind)?.includes(row.protocol) === true);
  async function importKey(context: RequestContext, credential: z.infer<typeof credentialSchema>) {
    if ('apiKey' in credential) return credential.apiKey;
    const { value } = await get(context, credential.configurationId);
    if (!usesOpenAi(value.baseUrl) || !value.secretRef)
      throw new ApplicationError('invalid_request', 'No OpenAI key in this configuration');
    const key = await secretStore(context).read(value.secretRef);
    if (!key) throw new ApplicationError('not_found', 'Saved OpenAI key unavailable');
    return key;
  }
  const api: RuntimeModelSettings & ConfiguredModelSettings = {
    ...configured.api,
    async testResponses(input) {
      const parsed = credentialSchema.options[0]
        .extend({ baseUrl: inputSchema.shape.baseUrl, model: text })
        .safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid Responses provider');
      const { baseUrl, apiKey, model } = parsed.data;
      const response = await modelFetch(
        new URL(baseUrl.replace(/\/+$/, '') + '/responses'),
        {
          method: 'POST',
          signal: AbortSignal.timeout(12000),
          headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            input: [{ role: 'user', content: 'Reply OK.' }],
            store: false,
            max_output_tokens: 64,
          }),
        },
        shared,
      ).catch(() => null);
      if (!response) return { ok: false, reason: 'network' };
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, httpStatus: response.status };
      }
      return verifyProtocolProbe('responses', await boundedJson(response).catch(() => null));
    },
    async discoverGptModels(context, input) {
      return (await api.discoverModelCatalog(context, input)).map(({ id }) => id);
    },
    async discoverModelCatalog(context, input) {
      const parsed = z
        .union([
          credentialSchema,
          credentialSchema.options[0].extend({ baseUrl: inputSchema.shape.baseUrl }),
        ])
        .safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid OpenAI credential');
      const key = await importKey(context, parsed.data);
      const base = 'baseUrl' in parsed.data ? parsed.data.baseUrl.replace(/\/+$/, '') : openAiUrl;
      const response = await modelFetch(
        new URL(base + '/models'),
        {
          headers: { authorization: 'Bearer ' + key },
          signal: AbortSignal.timeout(10000),
        },
        shared,
      ).catch(() => {
        throw new ApplicationError('unavailable', 'OpenAI model catalog unreachable');
      });
      if (!response.ok) {
        const code =
          response.status === 401 || response.status === 403
            ? 'forbidden'
            : response.status === 429
              ? 'rate_limited'
              : 'unavailable';
        throw new ApplicationError(code, 'OpenAI model catalog request failed');
      }
      const catalog = parseModelCatalog(await boundedJson(response));
      return base === openAiUrl ? catalog.filter(({ id }) => isGptModel(id)) : catalog;
    },
    async importGptModels(context, input) {
      const parsed = z
        .strictObject({
          credential: credentialSchema,
          models: z.array(text.refine(isGptModel)).nonempty(),
        })
        .safeParse(input);
      if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid GPT import');
      const key = await importKey(context, parsed.data.credential);
      const store = secretStore(context);
      const written: string[] = [];
      try {
        return await options.storage.transaction(context, async (tx) => {
          const rows = await scopedRecords(context, tx);
          const existing = new Set(
            rows.filter((row) => usesOpenAi(row.value.baseUrl)).map((row) => row.value.model),
          );
          for (const model of new Set(parsed.data.models)) {
            if (existing.has(model)) continue;
            const secretRef = randomUUID();
            await store.write(secretRef, key);
            written.push(secretRef);
            const id = randomUUID();
            await assertFreeModelId(tx, id);
            await tx.put<Saved>(collection, {
              id,
              expectedRevision: null,
              value: {
                principalId: context.principalId,
                name: model,
                model,
                baseUrl: openAiUrl,
                protocol: 'responses',
                secretRef,
              },
            });
          }
          return { added: written.length };
        });
      } catch (error) {
        await Promise.all(written.map((ref) => store.delete(ref)));
        throw error;
      }
    },
    list: async (context) =>
      (await records(context)).filter((row) => !row.value.accountProviderId).map(safe),
    async save(context, input) {
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid model configuration');
      const value = parsed.data;
      if (value.protocol !== 'responses' && typeof value.maxOutputTokens === 'number')
        throw new ApplicationError(
          'invalid_request',
          'Output token limits require the Responses API protocol',
        );
      const previous = value.expectedRevision === null ? null : await get(context, value.id);
      if (previous && previous.revision !== value.expectedRevision)
        throw new ApplicationError(
          'conflict',
          'Model configuration changed; refresh before saving',
        );
      const next: Saved = {
        principalId: context.principalId,
        name: value.name,
        model: value.model,
        protocol: value.protocol,
        baseUrl: value.baseUrl,
      };
      if (typeof value.maxOutputTokens === 'number') next.maxOutputTokens = value.maxOutputTokens;
      else if (
        value.maxOutputTokens === undefined &&
        value.protocol === 'responses' &&
        previous?.value.protocol === 'responses' &&
        previous.value.maxOutputTokens !== undefined
      )
        next.maxOutputTokens = previous.value.maxOutputTokens;
      const contextWindow =
        value.contextWindow === undefined ? previous?.value.contextWindow : value.contextWindow;
      const overrides =
        value.metadataOverrides === undefined
          ? previous?.value.metadataOverrides
          : value.metadataOverrides;
      if (contextWindow) next.contextWindow = contextWindow;
      if (overrides) next.metadataOverrides = overrides as ModelMetadata;
      const capacity = contextWindow ?? overrides?.contextWindow;
      if (
        capacity &&
        Math.max(next.maxOutputTokens ?? 0, overrides?.maxOutputTokens ?? 0) >= capacity
      )
        throw new ApplicationError(
          'invalid_request',
          'Output tokens must be smaller than the context window',
        );
      if (
        previous?.value.secretRef &&
        value.apiKey === undefined &&
        new URL(previous.value.baseUrl!).origin !== new URL(value.baseUrl).origin
      )
        throw new ApplicationError(
          'invalid_request',
          'Re-enter the credential for the new endpoint',
        );
      const replaced = previous && previous.value.model !== value.model;
      let detached: AfterModelDetach | undefined;
      const store = secretStore(context);
      if (typeof value.apiKey === 'string') {
        next.secretRef = randomUUID();
        await store.write(next.secretRef, value.apiKey);
      } else if (value.apiKey === undefined && previous?.value.secretRef)
        next.secretRef = previous.value.secretRef;
      const retired = [...(previous?.value.retiredSecretRefs ?? [])];
      if (previous?.value.secretRef && previous.value.secretRef !== next.secretRef)
        retired.push(previous.value.secretRef);
      if (retired.length) next.retiredSecretRefs = retired;
      const result = await writeModels(context, replaced ? [value.id] : [], async (tx) => {
        if (!previous) await assertFreeModelId(tx, value.id);
        const existing = await tx.get<Saved>(collection, value.id);
        if (existing?.value.principalId && existing.value.principalId !== context.principalId)
          throw new ApplicationError('forbidden', 'Model configuration is not owned');
        if ((existing?.revision ?? null) !== value.expectedRevision)
          throw new ApplicationError(
            'conflict',
            'Model configuration changed; refresh before saving',
          );
        if (replaced)
          detached = await detachModelReferences(tx, context, new Set([value.id]), options);
        return tx.put(collection, {
          id: value.id,
          expectedRevision: value.expectedRevision,
          value: next,
        });
      }).catch(async (error) => {
        if (typeof value.apiKey === 'string' && next.secretRef) await store.delete(next.secretRef);
        throw error;
      });
      await changed(context, [value.id]);
      await afterDetach(detached);
      // The old immutable credential may still serve an accepted native Run. Do not revoke it here.
      return safe(result);
    },
    async remove(context, id, expectedRevision) {
      await get(context, id);
      const { removed, detached } = await writeModels(context, [id], async (tx) => {
        const current = await tx.get<Saved>(collection, id);
        if (!current || current.revision !== expectedRevision)
          throw new ApplicationError(
            'conflict',
            'Model configuration changed; refresh before deleting',
          );
        const detached = await detachModelReferences(tx, context, new Set([id]), options);
        await tx.delete(collection, id);
        return { removed: current.value, detached };
      });
      await changed(context, [id]);
      for (const [key, route] of routes) {
        if (
          route.configurationId === id &&
          route.context.principalId === context.principalId &&
          dataScopeKey(route.context.scope) === dataScopeKey(context.scope)
        )
          routes.delete(key);
      }
      await afterDetach(detached);
      for (const reference of [
        ...(removed.retiredSecretRefs ?? []),
        ...(removed.secretRef ? [removed.secretRef] : []),
      ])
        await secretStore(context).delete(reference);
    },
    providers: async () =>
      options.providers.map(({ id, name, runtimes, inferenceProtocol }) => ({
        id,
        name,
        runtimes,
        inferenceSupported: Boolean(inferenceProtocol),
      })),
    providerModels(context, id) {
      const source = provider(id);
      return accountModels(context, source, source.inferenceProtocol);
    },
  };
  type Route = {
    context: RequestContext;
    configurationId: string;
    row: Saved;
    conversationId: string;
    runId?: string;
    namespace?: string;
    token: string;
  };
  const routes = new Map<string, Route>();
  const modelUsage = options.modelUsage;
  async function routeBinding(
    context: RequestContext,
    routeId: string,
    value: Saved,
    revision: number,
    conversationId: string,
    lifetime?: 'one-shot',
  ): Promise<{
    baseUrl: string;
    apiKey: string;
    beginRun(runId: string, namespace?: 'direct' | 'side' | 'goal'): void;
    release?(): void;
  }> {
    const baseUrl = await listen();
    const key =
      '/models/' +
      digest([
        dataScopeKey(context.scope),
        context.principalId,
        routeId,
        revision,
        value.protocol,
        conversationId,
        ...(lifetime === 'one-shot' ? [randomUUID()] : []),
      ]);
    let route = routes.get(key);
    if (!route) {
      route = {
        context: structuredClone(context),
        configurationId: routeId,
        row: structuredClone(value),
        conversationId,
        token: randomBytes(32).toString('base64url'),
      };
      routes.set(key, route);
    }
    return {
      baseUrl: baseUrl + key,
      apiKey: route.token,
      ...(lifetime === 'one-shot' && {
        release: (() => {
          const release = retain(context, routeId);
          return () => {
            release();
            routes.delete(key);
          };
        })(),
      }),
      beginRun: (runId: string, namespace = 'direct') => {
        route.runId = runId;
        route.namespace = namespace;
      },
    };
  }
  async function forwardCustomModel(
    route: Route,
    body: Record<string, unknown>,
    observation:
      | {
          onModelRequest(outbound: Record<string, unknown>): void;
          onModelResponse(
            response: Response,
            protocol: 'openai' | 'responses' | 'google',
          ): Response;
        }
      | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    const key = route.row.secretRef
      ? await secretStore(route.context).read(route.row.secretRef)
      : null;
    if (route.row.secretRef && !key)
      throw new ApplicationError('unavailable', 'Model credential is missing');
    const outbound = { ...body, max_output_tokens: route.row.maxOutputTokens };
    observation?.onModelRequest(outbound);
    signal.throwIfAborted();
    const response = await modelFetch(
      new URL(route.row.baseUrl!.replace(/\/+$/, '') + '/responses'),
      {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: 'Bearer ' + key } : {}),
        },
        body: JSON.stringify(outbound),
      },
      shared,
    );
    return observation ? observation.onModelResponse(response, 'responses') : response;
  }
  let address: string | undefined;
  let listening: Promise<string> | undefined;
  const activeRequests = new Set<Promise<void>>();
  const server = createServer((req, res) => {
    const operation = forwardModel(req, res);
    activeRequests.add(operation);
    const remove = () => activeRequests.delete(operation);
    void operation.then(remove, remove);
  });
  async function forwardModel(req: IncomingMessage, res: ServerResponse) {
    const route = routes.get(
      new URL(req.url ?? '', 'http://localhost').pathname.replace(
        /\/(?:responses|chat\/completions)$/,
        '',
      ),
    );
    const authorization = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from('Bearer ' + route?.token);
    if (
      !route ||
      authorization.length !== expected.length ||
      !timingSafeEqual(authorization, expected) ||
      req.method !== 'POST' ||
      req.headers.origin
    ) {
      res.writeHead(401);
      res.end();
      return;
    }
    const endpoint = route.row.protocol === 'responses' ? '/responses' : '/chat/completions';
    const runId = route.runId;
    const namespace = route.namespace ?? 'direct';
    if (!req.url?.endsWith(endpoint) || !runId) {
      res.writeHead(409);
      res.end();
      return;
    }
    const observationId = 'run:' + runId;
    let receipt: ReturnType<typeof observeModelCall> | undefined;
    let receivedProviderResponse = false;
    let forwarded = false;
    let inputCapture: Promise<void> | undefined;
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const bytes of req) {
        size += bytes.length;
        if (size > 8 * 1024 * 1024)
          throw new ApplicationError('too_large', 'Model request too large');
        chunks.push(Buffer.from(bytes));
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
      if (!body || typeof body !== 'object' || Array.isArray(body))
        throw new ApplicationError('invalid_request', 'Invalid model request');
      const retainOutput =
        (await modelUsage?.isPromptRetentionEnabled(route.context).catch(() => false)) ?? false;
      const request = body as Record<string, unknown>;
      const observation = modelUsage
        ? {
            onModelRequest(outbound: Record<string, unknown>) {
              const capturedAt = new Date().toISOString();
              const callId = randomUUID();
              receipt = observeModelCall(callId, capturedAt, retainOutput);
              inputCapture = modelUsage
                .capturePrompt(
                  route.context,
                  observationId,
                  'provider_request',
                  () =>
                    Object.fromEntries(
                      Object.entries(modelPromptFields(outbound)).map(([key, value]) => [
                        key,
                        JSON.stringify(value),
                      ]),
                    ),
                  capturedAt,
                  callId,
                )
                .catch(() => undefined);
            },
            onModelResponse(response: Response, protocol: 'openai' | 'responses' | 'google') {
              receivedProviderResponse = true;
              return receipt?.wrap(response, protocol) ?? response;
            },
          }
        : undefined;
      const upstream = route.row.accountProviderId
        ? await provider(route.row.accountProviderId).forward(route.context, {
            model: route.row.model,
            protocol: route.row.protocol,
            conversationId: route.conversationId,
            runId,
            namespace,
            body: request,
            ...(observation ?? {}),
            signal: controller.signal,
          })
        : await forwardCustomModel(route, request, observation, controller.signal);
      const response = receivedProviderResponse
        ? upstream
        : (receipt?.wrap(upstream, route.row.protocol === 'responses' ? 'responses' : 'openai') ??
          upstream);
      res.writeHead(response.status, {
        'content-type': response.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
      });
      if (response.body) await pipeline(Readable.fromWeb(response.body as never), res);
      else res.end();
      forwarded = true;
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const code = error instanceof ApplicationError ? error.code : 'unavailable';
      res.writeHead(
        code === 'unauthenticated'
          ? 401
          : code === 'forbidden'
            ? 403
            : code === 'invalid_request'
              ? 400
              : code === 'too_large'
                ? 413
                : 502,
        { 'content-type': 'application/json' },
      );
      res.end(JSON.stringify({ error: { message: code, type: code } }));
    } finally {
      if (modelUsage && receipt) {
        const { call, output } = receipt.finish(forwarded);
        // Retention failures are reported by the sink and cannot change the forwarded response.
        await Promise.allSettled([
          inputCapture,
          output
            ? modelUsage.capturePrompt(
                route.context,
                call.id,
                'provider_response',
                () => ({ modelOutput: JSON.stringify({ choices: output }) }),
                call.capturedAt,
              )
            : undefined,
        ]);
        await modelUsage.recordCall(route.context, observationId, call).catch(() => undefined);
      }
    }
  }
  async function listen() {
    listening ??= new Promise<string>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        const bound = server.address();
        if (!bound || typeof bound === 'string') {
          reject(new Error('model_proxy_address_missing'));
          return;
        }
        address = 'http://127.0.0.1:' + bound.port;
        resolve(address);
      });
    });
    return listening;
  }
  const registry: RuntimeModelRegistry = {
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async list(context, target) {
      const custom = (await records(context))
        .filter((row) => !row.value.accountProviderId && compatible(target, row.value))
        .map((row) => ({
          ...reference(context, row),
          ...publicMetadata(legacyMetadata(row.value)),
          name: row.value.name,
          source: 'custom' as const,
          sourceName: '自定义服务',
          ...(row.value.baseUrl && { vendor: new URL(row.value.baseUrl).hostname }),
        }));
      const accounts: RuntimeModel[] = [];
      for (const [providerId, source] of providers) {
        try {
          const selected = new Map<string, RuntimeModel>();
          for await (const { protocol, models } of accountCatalogs(context, source, target)) {
            for (const model of models) {
              const prior = selected.get(model.id);
              if (prior && (prior.available !== false || model.available === false)) continue;
              selected.set(model.id, {
                ...model,
                ...accountReference(context, source.id, model.id),
                protocol,
                source: 'custom',
                sourceName: source.name,
              });
            }
          }
          for (const model of selected.values()) accounts.push(model);
        } catch (error) {
          modelLog.warn('account_model_provider_unavailable', {
            providerId,
            reason: error instanceof ApplicationError ? error.code : 'unavailable',
          });
        }
      }
      return [...custom, ...(await configured.list(context, target)), ...accounts];
    },
    resolve: reserveOneShot(async (context, target, selection, conversationId, lifetime) => {
      if (Boolean(selection.configurationId) === Boolean(selection.accountProviderId))
        throw new ApplicationError('invalid_request', 'model_reference_required');
      if (selection.configurationId) {
        const match = await configured.find(context, selection.configurationId, target);
        if (match) {
          if (match.driver.id !== selection.id || match.driver.provider !== selection.provider)
            throw new ApplicationError(
              'conflict',
              'Model configuration changed; refresh the selection',
            );
          const key = await configured.credential(context, match.secretRef);
          return {
            bindingFingerprint: match.bindingFingerprint,
            model: { ...match.driver, ...(key ? { apiKey: key } : {}) },
            ...(lifetime === 'one-shot'
              ? { release: retain(context, selection.configurationId) }
              : {}),
          };
        }
      }
      let value: Saved;
      let ref: RuntimeModelSelection;
      let routeId: string;
      let revision: number;
      let accountModel: RuntimeModel | undefined;
      if (selection.accountProviderId) {
        const source = provider(selection.accountProviderId);
        let protocol: AccountModelProtocol | undefined;
        for await (const { protocol: candidate, models } of accountCatalogs(
          context,
          source,
          target,
        )) {
          accountModel = models.find((m) => m.id === selection.id && m.available !== false);
          if (accountModel) {
            protocol = candidate;
            break;
          }
        }
        if (!protocol)
          throw new ApplicationError(
            'invalid_request',
            'This Harness does not support the account model',
          );
        ref = accountReference(context, source.id, selection.id);
        value = {
          principalId: context.principalId,
          name: accountModel?.name ?? selection.id,
          model: selection.id,
          accountProviderId: source.id,
          protocol,
        };
        routeId = ref.provider!;
        revision = 0;
      } else {
        const row = await get(context, selection.configurationId!);
        ref = reference(context, row);
        value = row.value;
        routeId = row.id;
        revision = row.revision;
      }
      if (ref.id !== selection.id || ref.provider !== selection.provider)
        throw new ApplicationError(
          'conflict',
          'Model configuration changed; refresh the selection',
        );
      if (!compatible(target, value))
        throw new ApplicationError(
          'invalid_request',
          'This Harness does not support the model protocol',
        );
      if (value.accountProviderId) {
        accountModel ??= await available(context, value, value.protocol);
        if (accountModel) value = { ...value, name: accountModel.name };
        const proxy = await routeBinding(
          context,
          routeId,
          value,
          revision,
          conversationId,
          lifetime,
        );
        return {
          model: {
            id: value.model,
            provider: ref.provider!,
            protocol: value.protocol,
            name: value.name,
            baseUrl: proxy.baseUrl,
            apiKey: proxy.apiKey,
            ...(accountModel && accountMetadata(accountModel)),
          },
          ...(proxy.release ? { release: proxy.release } : {}),
          beginRun: proxy.beginRun,
        };
      }
      const responsesRequestMaxOutputTokens = value.maxOutputTokens;
      const { sources: _sources, ...metadata } = legacyMetadata(value);
      if (responsesRequestMaxOutputTokens !== undefined && value.protocol === 'responses') {
        const proxy = await routeBinding(
          context,
          routeId,
          value,
          revision,
          conversationId,
          lifetime,
        );
        return {
          model: {
            id: value.model,
            provider: ref.provider!,
            protocol: value.protocol,
            name: value.name,
            baseUrl: proxy.baseUrl,
            apiKey: proxy.apiKey,
            ...metadata,
            maxOutputTokens: responsesRequestMaxOutputTokens,
          },
          ...(proxy.release ? { release: proxy.release } : {}),
          beginRun: proxy.beginRun,
        };
      }
      const key = value.secretRef ? await secretStore(context).read(value.secretRef) : null;
      if (value.secretRef && !key)
        throw new ApplicationError('unavailable', 'Model credential is missing');
      return {
        model: {
          id: value.model,
          provider: ref.provider!,
          protocol: value.protocol,
          name: value.name,
          baseUrl: value.baseUrl!,
          ...metadata,
          ...(key ? { apiKey: key } : {}),
        },
        ...(lifetime === 'one-shot' ? { release: retain(context, routeId) } : {}),
      };
    }),
  };
  function reserveOneShot(
    resolve: RuntimeModelRegistry['resolve'],
  ): RuntimeModelRegistry['resolve'] {
    return async (context, target, selection, conversationId, lifetime) => {
      // Reserve before the first asynchronous lookup. The returned binding then owns its lease.
      const release =
        lifetime === 'one-shot' && selection.configurationId
          ? retain(context, selection.configurationId)
          : undefined;
      try {
        return await resolve(context, target, selection, conversationId, lifetime);
      } finally {
        release?.();
      }
    };
  }
  function publicMetadata({ sources, ...metadata }: ResolvedModelMetadata) {
    return Object.keys(metadata).length ? { ...metadata, metadataSources: sources } : {};
  }
  async function authorizeOrigin(context: RequestContext, input: InferenceReference) {
    if (input.originProfileId)
      await options.authorizeOrigin?.(context, input.originProfileId, {
        id: input.model,
        ...(input.configurationId ? { configurationId: input.configurationId } : {}),
        ...(input.accountProviderId ? { accountProviderId: input.accountProviderId } : {}),
      });
  }
  async function resolveMetadata(context: RequestContext, input: InferenceReference) {
    await authorizeOrigin(context, input);
    if (Boolean(input.configurationId) === Boolean(input.accountProviderId))
      throw new ApplicationError('invalid_request', 'model_reference_required');
    if (input.configurationId) {
      const match = await configured.find(context, input.configurationId);
      if (match) {
        if (match.driver.id !== input.model)
          throw new ApplicationError('conflict', 'model_configuration_changed');
        return match.metadata;
      }
      const { value } = await get(context, input.configurationId);
      if (value.model !== input.model)
        throw new ApplicationError('conflict', 'model_configuration_changed');
      return legacyMetadata(value);
    }
    const source = providers.get(input.accountProviderId!);
    const protocol = source?.inferenceProtocol;
    return resolveModelMetadata({
      liveCatalog:
        source && protocol
          ? cachedAccounts.get(accountCatalogKey(context, source.id, protocol))?.get(input.model)
          : undefined,
    });
  }
  async function inferenceTarget(context: RequestContext, input: InferenceReference) {
    await authorizeOrigin(context, input);
    if (Boolean(input.configurationId) === Boolean(input.accountProviderId))
      throw new ApplicationError('invalid_request', 'model_reference_required');
    if (input.configurationId) {
      const match = await configured.find(context, input.configurationId);
      if (match) {
        if (match.driver.id !== input.model)
          throw new ApplicationError('conflict', 'model_configuration_changed');
        return {
          row: { ...match.driver, model: match.driver.id, accountProviderId: undefined },
          key: await configured.credential(context, match.secretRef),
          metadata: match.metadata,
        };
      }
    }
    let row: Saved;
    if (input.configurationId) {
      row = (await get(context, input.configurationId)).value;
      if (row.model !== input.model)
        throw new ApplicationError('conflict', 'model_configuration_changed');
    } else {
      const source = provider(input.accountProviderId!);
      const protocol = source.inferenceProtocol;
      if (!protocol) throw new ApplicationError('unavailable', 'model_protocol_unavailable');
      row = {
        principalId: context.principalId,
        name: input.model,
        model: input.model,
        accountProviderId: source.id,
        protocol,
      };
    }
    if (row.accountProviderId) await available(context, row, row.protocol);
    const key = row.secretRef ? await secretStore(context).read(row.secretRef) : null;
    if (row.secretRef && !key)
      throw new ApplicationError('unavailable', 'model_credential_missing');
    return {
      row,
      key,
      metadata: row.accountProviderId ? await resolveMetadata(context, input) : legacyMetadata(row),
    };
  }

  return {
    api,
    registry,
    resolveMetadata,
    assertModelsUnused,
    // Keep catalogs independent: a signed-out provider must not hide local configurations.
    inferenceModelCatalogs(context: RequestContext): Promise<RuntimeModel[]>[] {
      const saved = api.list(context).then((rows) =>
        rows.map((row) => ({
          id: row.model,
          configurationId: row.id,
          name: row.name,
          source: 'custom' as const,
        })),
      );
      return [
        saved,
        configured.list(context),
        ...options.providers
          .filter((source) => source.inferenceProtocol)
          .map(async (source) =>
            (await accountModels(context, source, source.inferenceProtocol))
              .filter((m) => m.available !== false)
              .map((m) => ({
                ...m,
                accountProviderId: source.id,
                sourceName: source.name,
              })),
          ),
      ];
    },
    async checkInference(context: RequestContext, input: InferenceReference): Promise<void> {
      await inferenceTarget(context, input);
    },
    /** Pure inference for host services. Reuses scoped saved credentials/account transport. */
    async complete(
      context: RequestContext,
      input: InferenceReference & {
        namespace?: string;
        prompt: string;
        maxOutputTokens: number;
        signal: AbortSignal;
      },
    ): Promise<string> {
      const { row, key, metadata } = await inferenceTarget(context, input);
      const endpoint = {
        protocol: row.protocol,
        baseUrl: row.baseUrl ?? openAiUrl,
        ...('authHeader' in row && row.authHeader ? { authHeader: row.authHeader } : {}),
      };
      const limit = Math.min(
        input.maxOutputTokens,
        metadata.maxOutputTokens ?? Infinity,
        row.accountProviderId ? Infinity : (row.maxOutputTokens ?? Infinity),
      );
      const { url, body } = completionRequest(endpoint, row.model, input.prompt, limit);
      await authorizeOrigin(context, input);
      let response: Response;
      if (row.accountProviderId) {
        const requestId = randomUUID();
        response = await provider(row.accountProviderId).forward(context, {
          model: row.model,
          protocol: row.protocol,
          conversationId: 'memory-' + requestId,
          runId: 'memory-' + requestId,
          namespace: input.namespace ?? 'memory-compress',
          body,
          onModelRequest: captureModelPrompt,
          signal: input.signal,
        });
      } else {
        input.signal.throwIfAborted();
        captureModelPrompt(body);
        response = await modelFetch(
          url,
          {
            method: 'POST',
            signal: input.signal,
            headers: modelHeaders(endpoint, key),
            body: JSON.stringify(body),
          },
          shared,
        );
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new ApplicationError('unavailable', 'model_http_error');
      }
      const value: unknown = await response.json();
      captureModelResponse(
        row.protocol === 'responses'
          ? 'responses'
          : row.protocol === 'gemini'
            ? 'google'
            : row.protocol === 'anthropic-messages'
              ? 'anthropic'
              : 'openai',
        row.model,
        value,
        row.accountProviderId,
      );
      return completionText(row.protocol, value);
    },
    async selection(context: RequestContext, model: RuntimeModelSelection) {
      if (model.configurationId && model.accountProviderId)
        throw new ApplicationError('invalid_request', 'model_reference_required');
      if (!model.configurationId) return model;
      const match = await configured.find(context, model.configurationId);
      const ref = match
        ? {
            id: match.driver.id,
            provider: match.driver.provider,
            configurationId: model.configurationId,
          }
        : reference(context, await get(context, model.configurationId));
      if (model.id !== ref.id)
        throw new ApplicationError('conflict', 'model_configuration_changed');
      return {
        ...ref,
        ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
      };
    },
    async close() {
      if (address) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
      await Promise.allSettled(activeRequests);
      routes.clear();
      listeners.clear();
      cachedAccounts.clear();
      configured.close();
    },
  };
}
