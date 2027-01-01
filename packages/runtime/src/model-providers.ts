import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ApplicationError,
  dataScopeKey,
  modelEndpointSchema,
  modelMetadataSchema,
  modelProtocolSchema,
  resolveModelMetadata,
  supportsDriverAuth,
  type ConfiguredModelSettings,
  type ConfiguredModelProvider,
  type ConfiguredProviderModel,
  type ModelCatalogEntry,
  type ModelProviderEndpoint,
  type RuntimeModelProtocol,
  type RequestContext,
  type SaveConfiguredModelProvider,
  type RuntimeModel,
  type ModelMetadata,
} from '@hi-harness/contracts';
import type { StorageService, StorageTransaction, StoredRecord } from '@hi-harness/storage';
import type { SecretStore } from '@hi-harness/credentials';
import type { InstalledModelCatalog } from '@hi-harness/plugin-sdk';
import type {
  AfterModelDetach,
  DetachConversationModels,
  DetachConversationModelsInput,
  ModelChangeListener,
  RuntimeModelTarget,
} from './api.js';
import { createModelCatalog } from './model-presets.js';
import { standardModelMetadata } from './model-standard-catalog.js';
import {
  boundedJson,
  checkEndpoint,
  completionRequest,
  discoverModels,
  modelFetch,
  modelHeaders,
  normalizeEndpoint,
  verifyProtocolProbe,
} from './model-transport.js';

const providers = 'runtime-model-providers';
const index = 'runtime-model-provider-model-index';
const flat = 'runtime-model-configurations';
const identifier = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const apiKey = z
  .string()
  .trim()
  .min(1)
  .max(16384)
  .regex(/^[!-~]+$/);
const savedSchema = z.strictObject({ providerConfigId: z.uuid(), protocol: modelProtocolSchema });
const directSchema = modelEndpointSchema.extend({ apiKey: apiKey.optional() });
const discovery = z.union([savedSchema, directSchema]);
const test = z.union([
  savedSchema.extend({ model: identifier }),
  directSchema.extend({ model: identifier }),
]);
const schema = z.strictObject({
  id: z.uuid().optional(),
  expectedRevision: z.int().positive().nullable(),
  name: identifier,
  presetId: identifier.optional(),
  endpoints: z.array(modelEndpointSchema).min(1).max(4),
  preferredProtocol: modelProtocolSchema.optional(),
  defaults: modelMetadataSchema.optional(),
  apiKey: apiKey.nullish(),
  discoveryTokens: z.array(z.uuid()).max(8).optional(),
  models: z
    .array(
      z.strictObject({
        id: z.uuid().optional(),
        name: identifier,
        model: identifier,
        enabled: z.boolean().default(true),
        allowedProtocols: z.array(modelProtocolSchema).min(1).max(4).optional(),
        preferredProtocol: modelProtocolSchema.optional(),
        metadataOverrides: modelMetadataSchema.optional(),
      }),
    )
    .max(2000),
});
type StoredProvider = Omit<
  ConfiguredModelProvider,
  'id' | 'revision' | 'hasApiKey' | 'presetUnavailable'
> & {
  principalId: string;
  secretRef?: string;
  retiredSecretRefs?: string[];
  discoveryByEndpoint?: Record<string, readonly ModelCatalogEntry[]>;
  discoveryCredentialByEndpoint?: Record<string, string>;
};
const discoveryTtlMs = 15 * 60 * 1000;
const maxDiscoveries = 64;
type DiscoverySnapshot = ModelProviderEndpoint & {
  scopeKey: string;
  principalId: string;
  credentialHash: string;
  models: readonly ModelCatalogEntry[];
  expiresAt: number;
};
type ProviderRow = StoredRecord<StoredProvider>;
type Index = { principalId: string; providerId: string };
const conflict = () =>
  new ApplicationError('conflict', 'Model configuration changed; refresh the selection');
const invalid = () => new ApplicationError('invalid_request', 'Invalid model provider');
const missing = () => new ApplicationError('not_found', 'Model configuration not found');
const endpointKey = (endpoint: ModelProviderEndpoint) =>
  JSON.stringify([endpoint.protocol, endpoint.baseUrl]);
const credentialHash = (endpoint: ModelProviderEndpoint, key?: string | null) =>
  createHash('sha256')
    .update((endpoint.authHeader ?? '') + '\0' + (key ?? ''))
    .digest('hex');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function assertFreeModelId(tx: StorageTransaction, id: string) {
  if ((await tx.get(index, id)) || (await tx.get(flat, id)) || (await tx.get(providers, id)))
    throw conflict();
}
async function getProvider(tx: StorageTransaction, context: RequestContext, id: string) {
  const row = await tx.get<StoredProvider>(providers, id);
  if (!row || row.value.principalId !== context.principalId) throw missing();
  return row;
}
export async function getConfiguredModel(
  tx: StorageTransaction,
  context: RequestContext,
  id: string,
) {
  const pointer = await tx.get<Index>(index, id);
  if (!pointer) {
    const legacy = await tx.get<{ principalId: string; model: string }>(flat, id);
    if (!legacy || legacy.value.principalId !== context.principalId) throw missing();
    return { model: legacy.value.model };
  }
  if (pointer.value.principalId !== context.principalId) throw missing();
  const row = await getProvider(tx, context, pointer.value.providerId);
  const child = row.value.models.find((m) => m.id === id);
  if (!child?.enabled) throw missing();
  return { model: child.model, row, child };
}

// These settings services validate catalogs before entering storage. Recheck the selected
// child under the same write transaction as the setting, serialized against deletion.
export function withModelReferenceChecks(storage: StorageService): StorageService {
  return {
    accountTransaction: (context, operation) => storage.accountTransaction(context, operation),
    transaction(context, operation, options) {
      return storage.transaction(
        context,
        (tx) => {
          const put: StorageTransaction['put'] = async (collection, input) => {
            if (collection === 'output-settings' || collection === 'memory-generation-config') {
              type Ref = { configurationId?: string; model: string };
              const value = input.value as {
                reviewModel?: Ref;
                model?: Ref;
                graphModel?: { model?: Ref };
              };
              const refs =
                collection === 'output-settings'
                  ? [value.reviewModel]
                  : [value.model, value.graphModel?.model];
              for (const ref of refs) {
                if (!ref?.configurationId) continue;
                const saved = await getConfiguredModel(tx, context, ref.configurationId);
                if (saved.model !== ref.model) throw conflict();
              }
            }
            return tx.put(collection, input);
          };
          return operation(
            new Proxy(tx, {
              get(target, key) {
                if (key === 'put') return put;
                const member = Reflect.get(target, key);
                return typeof member === 'function' ? member.bind(target) : member;
              },
            }),
          );
        },
        options,
      );
    },
  };
}

export async function detachModelReferences(
  tx: StorageTransaction,
  context: RequestContext,
  ids: ReadonlySet<string>,
  options?: {
    detachConversationModels?: DetachConversationModels | undefined;
    isIncompatible?: DetachConversationModelsInput['isIncompatible'];
  },
): Promise<AfterModelDetach | undefined> {
  const isIncompatible = options?.isIncompatible;
  if (!ids.size && !isIncompatible) return;
  type Ref = { configurationId?: string };
  const matches = (value?: Ref | null) =>
    Boolean(value?.configurationId && ids.has(value.configurationId));

  const title = await tx.get<{ model?: Ref }>('sidechat-title-settings', context.principalId);
  if (matches(title?.value.model)) await tx.delete('sidechat-title-settings', context.principalId);

  const output = await tx.get<Record<string, unknown> & { reviewModel?: Ref }>(
    'output-settings',
    context.principalId,
  );
  if (output && matches(output.value.reviewModel)) {
    const { reviewModel: _removed, ...rest } = output.value;
    await tx.put('output-settings', {
      id: output.id,
      expectedRevision: output.revision,
      value: rest,
    });
  }

  const memory = await tx.get<
    Record<string, unknown> & { model?: Ref; graphModel?: { model?: Ref } | null }
  >('memory-generation-config', 'current');
  if (memory) {
    const clearModel = matches(memory.value.model);
    const clearGraph = matches(memory.value.graphModel?.model);
    if (clearModel || clearGraph) {
      const next = { ...memory.value };
      if (clearModel) delete next.model;
      if (clearGraph) delete next.graphModel;
      await tx.put('memory-generation-config', {
        id: memory.id,
        expectedRevision: memory.revision,
        value: next,
      });
    }
  }

  if (options?.detachConversationModels)
    return options.detachConversationModels(tx, context, {
      ids,
      ...(isIncompatible && { isIncompatible }),
    });

  const invalid = (profileId?: string, model?: Ref) =>
    matches(model) || (profileId && model && isIncompatible?.(profileId, model));
  const shared = await tx.get<Record<string, unknown> & { profileId?: string; model?: Ref }>(
    'agent-runtime-selection',
    'default',
  );
  if (shared && invalid(shared.value.profileId, shared.value.model)) {
    const { model: _removed, ...rest } = shared.value;
    await tx.put('agent-runtime-selection', {
      id: shared.id,
      expectedRevision: shared.revision,
      value: rest,
    });
  }

  const listAll = async <T>(
    name: string,
    visit: (row: StoredRecord<T>) => Promise<void>,
  ): Promise<void> => {
    let cursor: string | undefined;
    do {
      const page = await tx.list<T>(name, { limit: 100, ...(cursor ? { cursor } : {}) });
      for (const row of page.items) await visit(row);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  };

  await listAll<Record<string, unknown> & { profileId?: string; model?: Ref }>(
    'conversation-runtime-selection',
    async (row) => {
      if (!invalid(row.value.profileId, row.value.model)) return;
      const { model: _removed, ...rest } = row.value;
      await tx.put('conversation-runtime-selection', {
        id: row.id,
        expectedRevision: row.revision,
        value: rest,
      });
    },
  );

  await listAll<{ profileId?: string; model?: Ref }>('goal-runtime-model', async (row) => {
    if (invalid(row.value.profileId, row.value.model))
      await tx.delete('goal-runtime-model', row.id);
  });

  await listAll<Record<string, unknown> & { runtimeProfileId?: string; runtimeModel?: Ref }>(
    'conversation-views',
    async (row) => {
      if (!invalid(row.value.runtimeProfileId, row.value.runtimeModel)) return;
      const { runtimeModel: _removed, ...rest } = row.value;
      await tx.put('conversation-views', {
        id: row.id,
        expectedRevision: row.revision,
        value: rest,
      });
    },
  );
}

export function chooseModelEndpoint(
  provider: Pick<StoredProvider, 'endpoints' | 'preferredProtocol'>,
  model: ConfiguredProviderModel,
  protocols?: readonly RuntimeModelProtocol[],
  kind?: RuntimeModelTarget['kind'],
) {
  const allowed = protocols ?? provider.endpoints.map((e) => e.protocol);
  for (const protocol of [model.preferredProtocol, provider.preferredProtocol, ...allowed]) {
    if (
      !protocol ||
      !allowed.includes(protocol) ||
      (model.allowedProtocols && !model.allowedProtocols.includes(protocol))
    )
      continue;
    const endpoint = provider.endpoints.find((e) => e.protocol === protocol);
    if (endpoint && (!protocols || supportsDriverAuth(endpoint, kind))) return endpoint;
  }
}
export function createConfiguredProviders(options: {
  storage: StorageService;
  secretStore(context: RequestContext): SecretStore;
  pluginCatalogs?: readonly InstalledModelCatalog[] | undefined;
  shared: boolean;
  detachConversationModels?: DetachConversationModels | undefined;
  modelTarget?(context: RequestContext, profileId: string): RuntimeModelTarget | undefined;
  writeModels<T>(
    context: RequestContext,
    ids: readonly string[],
    write: (tx: StorageTransaction) => Promise<T>,
  ): Promise<T>;
  afterDetach(callback: AfterModelDetach | undefined): Promise<void>;
  changed: ModelChangeListener;
}) {
  const discoveries = new Map<string, DiscoverySnapshot>();
  function rememberDiscovery(
    context: RequestContext,
    endpoint: ModelProviderEndpoint,
    hash: string,
    models: readonly ModelCatalogEntry[],
  ) {
    const now = Date.now();
    for (const [token, entry] of discoveries) {
      if (entry.expiresAt > now && discoveries.size < maxDiscoveries) break;
      discoveries.delete(token);
    }
    const token = randomUUID();
    discoveries.set(token, {
      ...endpoint,
      scopeKey: dataScopeKey(context.scope),
      principalId: context.principalId,
      credentialHash: hash,
      models: structuredClone(models),
      expiresAt: now + discoveryTtlMs,
    });
    return token;
  }
  const catalog = createModelCatalog(options.pluginCatalogs);
  const read = (context: RequestContext, id: string) =>
    options.storage.transaction(context, (tx) => getProvider(tx, context, id));
  async function rows(context: RequestContext) {
    return options.storage.transaction(context, async (tx) => {
      const result: ProviderRow[] = [];
      let cursor: string | undefined;
      do {
        const page = await tx.list<StoredProvider>(providers, {
          limit: 50,
          ...(cursor ? { cursor } : {}),
        });
        result.push(...page.items.filter((row) => row.value.principalId === context.principalId));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return result;
    });
  }
  const snapshots = new WeakMap<
    readonly ModelCatalogEntry[],
    Map<string, ModelMetadata | undefined>
  >();
  function metadata(
    p: StoredProvider,
    m: ConfiguredProviderModel,
    endpoint: ModelProviderEndpoint,
  ) {
    const entries = p.discoveryByEndpoint?.[endpointKey(endpoint)];
    if (entries && !snapshots.has(entries))
      snapshots.set(entries, new Map(entries.map((e) => [e.id, e.metadata])));
    const vendor =
      p.presetId ??
      [...catalog.presets.values()].find((preset) =>
        preset.endpoints.some((e) => endpointKey(e) === endpointKey(endpoint)),
      )?.id;
    return resolveModelMetadata({
      userOverride: m.metadataOverrides,
      providerDefault: p.defaults,
      liveCatalog: entries ? snapshots.get(entries)?.get(m.model) : undefined,
      presetCatalog: catalog.metadata(p.presetId, m.model),
      builtinCatalog: standardModelMetadata(vendor, m.model),
    });
  }
  function project(row: ProviderRow): ConfiguredModelProvider {
    const {
      principalId: _owner,
      secretRef,
      retiredSecretRefs: _refs,
      discoveryByEndpoint: _snapshots,
      discoveryCredentialByEndpoint: _hashes,
      ...p
    } = row.value;
    return {
      ...p,
      id: row.id,
      revision: row.revision,
      hasApiKey: Boolean(secretRef),
      ...(p.presetId && !catalog.presets.has(p.presetId) ? { presetUnavailable: true } : {}),
      models: p.models.map((m) => ({
        ...m,
        resolvedMetadata: metadata(row.value, m, chooseModelEndpoint(p, m)!),
      })),
    };
  }
  function resolve(
    context: RequestContext,
    row: ProviderRow,
    m: ConfiguredProviderModel,
    target?: RuntimeModelTarget,
  ) {
    const endpoint = chooseModelEndpoint(row.value, m, target?.protocols, target?.kind);
    if (!endpoint || !m.enabled) return;
    const { sources, ...fields } = metadata(row.value, m, endpoint);
    const provider =
      'hh-user-' +
      digest([
        'configured-model-v1',
        dataScopeKey(context.scope),
        context.principalId,
        row.id,
        m.id,
      ]).slice(0, 32);
    const entry: RuntimeModel = {
      id: m.model,
      name: m.name,
      provider,
      configurationId: m.id,
      providerConfigId: row.id,
      protocol: endpoint.protocol,
      source: 'custom',
      sourceName: row.value.name,
      ...fields,
      metadataSources: sources,
    };
    const driver = {
      id: m.model,
      name: m.name,
      provider,
      ...endpoint,
      ...fields,
      ...(fields.capabilities?.reasoning !== undefined
        ? { reasoning: fields.capabilities.reasoning }
        : {}),
    };
    return {
      entry,
      driver,
      secretRef: row.value.secretRef,
      metadata: { sources, ...fields },
      bindingFingerprint: digest([driver, row.value.secretRef]),
    };
  }
  function notify(context: RequestContext, row: ProviderRow, ids: readonly string[]) {
    const models = new Map(row.value.models.map((model) => [model.id, model]));
    return options.changed(context, ids, (id, target) => {
      const model = models.get(id);
      return model ? resolve(context, row, model, target)?.bindingFingerprint : undefined;
    });
  }
  async function find(context: RequestContext, id: string, target?: RuntimeModelTarget) {
    const found = await options.storage.transaction(context, (tx) =>
      getConfiguredModel(tx, context, id),
    );
    if (!found.row) return;
    const result = resolve(context, found.row, found.child, target);
    if (!result) throw new ApplicationError('invalid_request', 'Unsupported model protocol');
    return result;
  }
  async function credential(context: RequestContext, secretRef?: string) {
    if (!secretRef) return;
    const key = await options.secretStore(context).read(secretRef);
    if (!key) throw new ApplicationError('unavailable', 'Model credential is missing');
    return key;
  }
  async function target(context: RequestContext, input: z.infer<typeof discovery>) {
    if (!('providerConfigId' in input))
      return { endpoint: normalizeEndpoint(input as ModelProviderEndpoint), key: input.apiKey };
    const row = await read(context, input.providerConfigId);
    const endpoint = row.value.endpoints.find((e) => e.protocol === input.protocol);
    if (!endpoint) throw invalid();
    return { row, endpoint, key: await credential(context, row.value.secretRef) };
  }
  const api: ConfiguredModelSettings = {
    async modelProviderPresets() {
      return structuredClone([...catalog.presets.values()]);
    },
    async configuredModelProviders(context) {
      return (await rows(context)).map(project);
    },
    async saveConfiguredModelProvider(context, input) {
      const parsed = schema.safeParse(input);
      if (!parsed.success) throw invalid();
      const value = parsed.data as SaveConfiguredModelProvider;
      if (Boolean(value.id) !== (value.expectedRevision !== null)) throw invalid();
      const id = value.id ?? randomUUID();
      const previous = value.id ? await read(context, id) : undefined;
      if ((previous?.revision ?? null) !== value.expectedRevision) throw conflict();
      const old = previous?.value;
      const endpoints = value.endpoints.map(normalizeEndpoint);
      const protocols = new Set(endpoints.map((e) => e.protocol));
      if (
        protocols.size !== endpoints.length ||
        (value.preferredProtocol && !protocols.has(value.preferredProtocol))
      )
        throw invalid();
      if (
        value.presetId &&
        !catalog.presets.has(value.presetId) &&
        value.presetId !== old?.presetId
      )
        throw invalid();
      for (const e of endpoints) await checkEndpoint(new URL(e.baseUrl), options.shared);
      if (
        old?.secretRef &&
        value.apiKey === undefined &&
        endpoints.some(
          (e) =>
            !old.endpoints.some(
              (prev) => new URL(prev.baseUrl).origin === new URL(e.baseUrl).origin,
            ),
        )
      )
        throw new ApplicationError(
          'invalid_request',
          'Re-enter the credential for the new endpoint',
        );
      const prior = new Map(old?.models.map((m) => [m.id, m]));
      const supplied = value.models.flatMap((m) => (m.id ? [m.id] : []));
      if (new Set(supplied).size !== supplied.length) throw invalid();
      const models = value.models.map((m) => {
        const original = m.id ? prior.get(m.id) : undefined;
        if (m.id && !original) throw conflict();
        if (
          m.allowedProtocols?.some((p) => !protocols.has(p)) ||
          (m.preferredProtocol &&
            (!protocols.has(m.preferredProtocol) ||
              (m.allowedProtocols && !m.allowedProtocols.includes(m.preferredProtocol))))
        )
          throw invalid();
        const merged = { ...value.defaults, ...m.metadataOverrides };
        // A child can replace the effort list and thereby invalidate an inherited default.
        if (m.metadataOverrides?.reasoningEfforts && !m.metadataOverrides.defaultReasoningEffort)
          delete merged.defaultReasoningEffort;
        if (!modelMetadataSchema.safeParse(merged).success) throw invalid();
        return {
          ...m,
          id: original?.model === m.model ? original.id : randomUUID(),
          enabled: m.enabled ?? true,
        };
      });
      const current = new Map(models.map((m) => [m.id, m]));
      if (
        current.size !== models.length ||
        new Set(models.map((m) => m.model)).size !== models.length
      )
        throw invalid();
      const removed = [...prior.keys()].filter(
        (id) => !current.has(id) || (prior.get(id)?.enabled && !current.get(id)?.enabled),
      );
      const store = options.secretStore(context);
      const created = typeof value.apiKey === 'string' ? randomUUID() : undefined;
      const secretRef = value.apiKey === undefined ? old?.secretRef : created;
      const retiredSecretRefs = [...(old?.retiredSecretRefs ?? [])];
      if (old?.secretRef && old.secretRef !== secretRef) retiredSecretRefs.push(old.secretRef);
      const effectiveKey =
        value.apiKey === undefined ? await credential(context, old?.secretRef) : value.apiKey;
      const discoveryByEndpoint: Record<string, readonly ModelCatalogEntry[]> = {};
      const discoveryCredentialByEndpoint: Record<string, string> = {};
      const scopeKey = dataScopeKey(context.scope);
      for (const endpoint of endpoints) {
        const key = endpointKey(endpoint);
        const hash = credentialHash(endpoint, effectiveKey);
        const priorEntries = old?.discoveryByEndpoint?.[key];
        // Only an unchanged credential and header can carry forward a pre-fingerprint catalog.
        const canInherit = old?.discoveryCredentialByEndpoint
          ? old.discoveryCredentialByEndpoint[key] === hash
          : value.apiKey === undefined &&
            old?.endpoints.some(
              (previous) =>
                endpointKey(previous) === key && previous.authHeader === endpoint.authHeader,
            );
        let entries = canInherit ? priorEntries : undefined;
        for (const token of value.discoveryTokens ?? []) {
          const entry = discoveries.get(token);
          if (
            entry &&
            entry.expiresAt > Date.now() &&
            entry.scopeKey === scopeKey &&
            entry.principalId === context.principalId &&
            entry.protocol === endpoint.protocol &&
            entry.baseUrl === endpoint.baseUrl &&
            entry.authHeader === endpoint.authHeader &&
            entry.credentialHash === hash
          )
            entries = entry.models;
        }
        if (entries) {
          discoveryByEndpoint[key] = entries;
          discoveryCredentialByEndpoint[key] = hash;
        }
      }
      const provider: StoredProvider = {
        principalId: context.principalId,
        name: value.name,
        models,
        endpoints,
        discoveryByEndpoint,
        discoveryCredentialByEndpoint,
        retiredSecretRefs,
        ...(value.preferredProtocol && { preferredProtocol: value.preferredProtocol }),
        ...(value.defaults && { defaults: value.defaults }),
        ...(value.presetId && { presetId: value.presetId }),
        ...(secretRef && { secretRef }),
      };
      if (created) await store.write(created, value.apiKey!);
      // A protocol edit can remove support on one driver while leaving other profiles valid.
      const protocolsChanged =
        old &&
        options.modelTarget &&
        (old.endpoints.some(
          (endpoint) =>
            !endpoints.some(
              (next) =>
                endpoint.protocol === next.protocol && endpoint.authHeader === next.authHeader,
            ),
        ) ||
          models.some(
            (model) =>
              model.allowedProtocols &&
              JSON.stringify(model.allowedProtocols) !==
                JSON.stringify(prior.get(model.id)?.allowedProtocols),
          ));
      const isIncompatible: DetachConversationModelsInput['isIncompatible'] = protocolsChanged
        ? (profileId, { configurationId }) => {
            if (!configurationId) return false;
            const before = prior.get(configurationId);
            const after = current.get(configurationId);
            if (!before?.enabled || !after?.enabled) return false;
            const target = options.modelTarget?.(context, profileId);
            return (
              !!target &&
              !!chooseModelEndpoint(old, before, target.protocols, target.kind) &&
              !chooseModelEndpoint(provider, after, target.protocols, target.kind)
            );
          }
        : undefined;
      let afterDetach: AfterModelDetach | undefined;
      let saved: ProviderRow;
      try {
        saved = await options.writeModels(context, removed, async (tx) => {
          if (!previous) await assertFreeModelId(tx, id);
          else if ((await getProvider(tx, context, id)).revision !== value.expectedRevision)
            throw conflict();
          afterDetach = await detachModelReferences(tx, context, new Set(removed), {
            detachConversationModels: options.detachConversationModels,
            isIncompatible,
          });
          const row = await tx.put(providers, {
            id,
            expectedRevision: value.expectedRevision,
            value: provider,
          });
          for (const childId of prior.keys())
            if (!current.has(childId)) await tx.delete(index, childId);
          for (const m of models)
            if (!prior.has(m.id)) {
              await assertFreeModelId(tx, m.id);
              await tx.put(index, {
                id: m.id,
                expectedRevision: null,
                value: { principalId: context.principalId, providerId: id },
              });
            }
          return row;
        });
      } catch (error) {
        if (created) await store.delete(created);
        throw error;
      }
      await notify(context, saved, [...prior.keys()]);
      await options.afterDetach(afterDetach);
      return project(saved);
    },
    async deleteConfiguredModelProvider(context, id, expectedRevision) {
      const row = await read(context, id);
      if (row.revision !== expectedRevision) throw conflict();
      const ids = row.value.models.map((m) => m.id);
      const afterDetach = await options.writeModels(context, ids, async (tx) => {
        if ((await getProvider(tx, context, id)).revision !== expectedRevision) throw conflict();
        const after = await detachModelReferences(tx, context, new Set(ids), options);
        for (const childId of ids) await tx.delete(index, childId);
        await tx.delete(providers, id);
        return after;
      });
      try {
        await options.changed(context, ids);
        await options.afterDetach(afterDetach);
      } finally {
        for (const ref of [...(row.value.retiredSecretRefs ?? []), row.value.secretRef])
          if (ref) await options.secretStore(context).delete(ref);
      }
    },
    async discoverProviderCatalog(context, input) {
      const parsed = discovery.safeParse(input);
      if (!parsed.success) throw invalid();
      const { row, endpoint, key } = await target(context, parsed.data);
      const models = await discoverModels(endpoint, key, options.shared).catch((error) => {
        if (error instanceof ApplicationError) throw error;
        throw new ApplicationError('unavailable', 'Model catalog unreachable');
      });
      const hash = credentialHash(endpoint, key);
      const discoveryToken = rememberDiscovery(context, endpoint, hash, models);
      if (!row) return { models, discoveryToken };
      const discoveryCredentialByEndpoint = {
        ...row.value.discoveryCredentialByEndpoint,
        [endpointKey(endpoint)]: hash,
      };
      const discoveryByEndpoint = {
        ...row.value.discoveryByEndpoint,
        [endpointKey(endpoint)]: models,
      };
      const saved = await options.storage.transaction(context, (tx) =>
        tx.put(providers, {
          id: row.id,
          expectedRevision: row.revision,
          value: { ...row.value, discoveryByEndpoint, discoveryCredentialByEndpoint },
        }),
      );
      await notify(
        context,
        saved,
        row.value.models.map((m) => m.id),
      );
      return { models, revision: saved.revision, discoveryToken };
    },
    async testProviderEndpoint(context, input) {
      const parsed = test.safeParse(input);
      if (!parsed.success) throw invalid();
      const { endpoint, key } = await target(context, parsed.data);
      const { url, body } = completionRequest(endpoint, parsed.data.model, 'Reply OK.', 64);
      const response = await modelFetch(
        url,
        {
          headers: modelHeaders(endpoint, key),
          signal: AbortSignal.timeout(15000),
          method: 'POST',
          body: JSON.stringify(body),
        },
        options.shared,
      ).catch(() => null);
      if (!response) return { ok: false, reason: 'network' };
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, httpStatus: response.status };
      }
      const payload = await boundedJson(response).catch(() => null);
      return verifyProtocolProbe(endpoint.protocol, payload);
    },
  };
  return {
    api,
    close: () => discoveries.clear(),
    find,
    credential,
    async list(context: RequestContext, target?: RuntimeModelTarget) {
      return (await rows(context)).flatMap((row) =>
        row.value.models.flatMap((m) => resolve(context, row, m, target)?.entry ?? []),
      );
    },
  };
}
