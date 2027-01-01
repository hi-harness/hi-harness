import type { JsonValue } from './common.js';

/** ask: ask for every risky action; auto: a reviewer agent decides; full: no approval, unrestricted access. */
export type RuntimePermission = 'ask' | 'auto' | 'full';
/** Safe native model identity; endpoints and credentials remain backend configuration. */
export interface RuntimeModelSelection {
  id: string;
  provider?: string;
  configurationId?: string;
  accountProviderId?: string;
  /** A native reasoning level explicitly selected for this conversation. */
  reasoningEffort?: string;
}
export interface RuntimeModel extends RuntimeModelSelection {
  name: string;
  description?: string;
  sourceName?: string;
  isDefault?: boolean;
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  capabilities?: ModelCapabilities;
  metadataSources?: ModelMetadataSources;
  providerConfigId?: string;
  protocol?: RuntimeModelProtocol;
  source: 'native' | 'custom';
  reasoningEfforts?: readonly string[];
  defaultReasoningEffort?: string;
  available?: boolean;
  unavailableReason?: string;
  unavailableJumpText?: string;
  unavailableJumpUrl?: string;
  budgetLabel?: string;
  /** Display metadata only. RuntimeModelSelection remains the execution identity. */
  iconUrl?: string;
  catalogSource?: { id: string; label?: string; order?: number };
  groupKey?: string;
  groupLabel?: string;
  levelKey?: string;
  levelLabel?: string;
  vendor?: string;
  consumptionLabel?: string;
}

/** Keep display metadata out of the conversation's persisted execution selection. */
export function selectRuntimeModel(
  model: { id: string } & {
    [K in Exclude<keyof RuntimeModelSelection, 'id'>]?: string | undefined;
  },
): RuntimeModelSelection {
  const { id, provider, configurationId, accountProviderId, reasoningEffort } = model;
  return {
    id,
    ...(provider && { provider }),
    ...(configurationId && { configurationId }),
    ...(accountProviderId && { accountProviderId }),
    ...(reasoningEffort && { reasoningEffort }),
  };
}

/** Service-side configuration only; not a client DTO or a model invocation implementation. */
export interface ModelProviderConfig {
  id: string;
  protocol: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  parameters: Readonly<Record<string, JsonValue>>;
  /** Resolved credential. Never persist in ContextPack, plugin state or client responses. */
  apiKey?: string;
}
export interface ModelProviderResolver {
  /** Returns an isolated copy of an enabled provider; omission selects the configured default. */
  get(providerId?: string): ModelProviderConfig;
}

export type RuntimeModelProtocol =
  | 'responses'
  | 'chat-completions'
  | 'anthropic-messages'
  | 'gemini';
export type AccountModelProtocol = 'responses' | 'chat-completions';
export type ModelProtocolAuthHeader = 'authorization' | 'x-api-key' | 'x-goog-api-key';
export interface ModelCapabilities {
  toolCalling?: boolean;
  imageInput?: boolean;
  structuredOutput?: boolean;
  reasoning?: boolean;
}
export interface ModelMetadata {
  /** Total input and output capacity, when reported. */
  contextWindow?: number;
  maxInputTokens?: number;
  /** Capacity only. This does not enable request rewriting. */
  maxOutputTokens?: number;
  reasoningEfforts?: readonly string[];
  defaultReasoningEffort?: string;
  capabilities?: ModelCapabilities;
}
export type ModelMetadataSource =
  | 'user-override'
  | 'provider-default'
  | 'live-catalog'
  | 'preset-catalog'
  | 'builtin-catalog'
  | 'unknown';
export interface ModelMetadataSources {
  contextWindow: ModelMetadataSource;
  maxInputTokens: ModelMetadataSource;
  maxOutputTokens: ModelMetadataSource;
  reasoningEfforts: ModelMetadataSource;
  defaultReasoningEffort: ModelMetadataSource;
  capabilities: {
    toolCalling: ModelMetadataSource;
    imageInput: ModelMetadataSource;
    structuredOutput: ModelMetadataSource;
    reasoning: ModelMetadataSource;
  };
}
export interface ResolvedModelMetadata extends ModelMetadata {
  sources: ModelMetadataSources;
}

export function resolveModelMetadata(
  input: {
    userOverride?: ModelMetadata | undefined;
    providerDefault?: ModelMetadata | undefined;
    liveCatalog?: ModelMetadata | undefined;
    presetCatalog?: ModelMetadata | undefined;
    builtinCatalog?: ModelMetadata | undefined;
  } = {},
): ResolvedModelMetadata {
  const layers = [
    ['user-override', input.userOverride],
    ['provider-default', input.providerDefault],
    ['live-catalog', input.liveCatalog],
    ['preset-catalog', input.presetCatalog],
    ['builtin-catalog', input.builtinCatalog],
  ] as const;
  const result: ResolvedModelMetadata = {
    sources: {
      contextWindow: 'unknown',
      maxInputTokens: 'unknown',
      maxOutputTokens: 'unknown',
      reasoningEfforts: 'unknown',
      defaultReasoningEffort: 'unknown',
      capabilities: {
        toolCalling: 'unknown',
        imageInput: 'unknown',
        structuredOutput: 'unknown',
        reasoning: 'unknown',
      },
    },
  };
  for (const [source, metadata] of layers) {
    if (!metadata) continue;
    for (const field of ['contextWindow', 'maxInputTokens', 'maxOutputTokens'] as const) {
      const value = metadata[field];
      if (
        result[field] === undefined &&
        value !== undefined &&
        Number.isSafeInteger(value) &&
        value > 0
      ) {
        result[field] = value;
        result.sources[field] = source;
      }
    }
    if (!result.reasoningEfforts && metadata.reasoningEfforts) {
      result.reasoningEfforts = [...metadata.reasoningEfforts];
      result.sources.reasoningEfforts = source;
    }
    for (const flag of ['toolCalling', 'imageInput', 'structuredOutput', 'reasoning'] as const) {
      const value = metadata.capabilities?.[flag];
      if (result.capabilities?.[flag] === undefined && typeof value === 'boolean') {
        (result.capabilities ??= {})[flag] = value;
        result.sources.capabilities[flag] = source;
      }
    }
  }
  for (const [source, metadata] of layers) {
    const effort = metadata?.defaultReasoningEffort;
    if (effort && result.reasoningEfforts?.includes(effort)) {
      result.defaultReasoningEffort = effort;
      result.sources.defaultReasoningEffort = source;
      break;
    }
  }
  return result;
}

export interface ModelProviderEndpoint {
  protocol: RuntimeModelProtocol;
  baseUrl: string;
  authHeader?: ModelProtocolAuthHeader;
}
export function supportsDriverAuth(
  endpoint: Pick<ModelProviderEndpoint, 'protocol' | 'authHeader'>,
  kind?: string,
): boolean {
  if (!endpoint.authHeader) return true;
  if (endpoint.protocol === 'gemini') return endpoint.authHeader === 'x-goog-api-key';
  if (endpoint.protocol === 'anthropic-messages')
    return (
      endpoint.authHeader === 'x-api-key' ||
      (kind === 'claude-code' && endpoint.authHeader === 'authorization')
    );
  return endpoint.authHeader === 'authorization';
}
export function driverProtocolForEndpoint(
  endpoint: Pick<ModelProviderEndpoint, 'protocol' | 'authHeader'>,
  kind?: string,
): RuntimeModelProtocol | undefined {
  return supportsDriverAuth(endpoint, kind) ? endpoint.protocol : undefined;
}
export type LegacyRuntimeModelProtocol = 'responses' | 'chat-completions';
export interface ConfiguredProviderModel {
  id: string;
  model: string;
  name: string;
  enabled: boolean;
  allowedProtocols?: readonly RuntimeModelProtocol[];
  preferredProtocol?: RuntimeModelProtocol;
  metadataOverrides?: ModelMetadata;
  resolvedMetadata?: ResolvedModelMetadata;
}
export interface ConfiguredModelProvider {
  id: string;
  revision: number;
  name: string;
  presetId?: string;
  presetUnavailable?: boolean;
  endpoints: readonly ModelProviderEndpoint[];
  preferredProtocol?: RuntimeModelProtocol;
  defaults?: ModelMetadata;
  hasApiKey: boolean;
  models: readonly ConfiguredProviderModel[];
}
export interface SaveConfiguredModelProvider
  extends Omit<
    ConfiguredModelProvider,
    'id' | 'revision' | 'models' | 'hasApiKey' | 'presetUnavailable'
  > {
  id?: string;
  expectedRevision: number | null;
  apiKey?: string | null;
  discoveryTokens?: readonly string[];
  models: readonly (Omit<ConfiguredProviderModel, 'id' | 'enabled' | 'resolvedMetadata'> & {
    id?: string;
    enabled?: boolean;
  })[];
}
export interface ModelProviderPreset {
  id: string;
  name: string;
  endpoints: readonly ModelProviderEndpoint[];
  preferredProtocol?: RuntimeModelProtocol;
  vendor?: string;
}
export interface ModelCatalogMetadataEntry {
  presetId: string;
  model: string;
  aliases?: readonly string[];
  metadata: ModelMetadata;
}
export interface ModelCatalogContribution {
  presets: readonly ModelProviderPreset[];
  models?: readonly ModelCatalogMetadataEntry[];
}
export type RuntimeExternalProviderMode = 'coexist' | 'native-only';
export interface RuntimeModelPolicy {
  profileId: string;
  revision: number;
  mode: RuntimeExternalProviderMode;
  lockedByHost: boolean;
}
export interface SaveRuntimeModelPolicy {
  profileId: string;
  expectedRevision: number | null;
  mode: RuntimeExternalProviderMode;
}
export type ProviderCatalogDiscoveryInput =
  | { providerConfigId: string; protocol: RuntimeModelProtocol }
  | (ModelProviderEndpoint & { apiKey?: string });
export interface ProviderCatalogDiscoveryResult {
  models: readonly ModelCatalogEntry[];
  revision?: number;
  discoveryToken?: string;
}
export type ProviderEndpointTestInput = ProviderCatalogDiscoveryInput & { model: string };
export interface ProviderEndpointTestResult {
  ok: boolean;
  httpStatus?: number;
  reason?: 'network' | 'protocol';
}

export interface RuntimeModelProvider {
  id: string;
  name: string;
  runtimes: Partial<Record<import('./runtime.js').RuntimeKind, readonly AccountModelProtocol[]>>;
  inferenceSupported?: boolean;
}
export interface RuntimeModelConfiguration {
  id: string;
  revision: number;
  name: string;
  model: string;
  protocol: RuntimeModelProtocol;
  baseUrl?: string;
  accountProviderId?: string;
  hasApiKey: boolean;
  contextWindow?: number;
  metadataOverrides?: ModelMetadata;
  /** Optional output token limit sent as max_output_tokens to Responses API providers. */
  maxOutputTokens?: number;
}
export interface SaveRuntimeModelConfiguration {
  id: string;
  expectedRevision: number | null;
  name: string;
  model: string;
  protocol: LegacyRuntimeModelProtocol;
  baseUrl: string;
  /** Omitted preserves the saved key; null removes it. Never returned. */
  apiKey?: string | null;
  contextWindow?: number | null;
  metadataOverrides?: ModelMetadata | null;
  /** Omitted preserves the saved limit; null removes it. Responses API providers only. */
  maxOutputTokens?: number | null;
}
export type GptImportCredential = { apiKey: string } | { configurationId: string };
export type ModelCatalogCredential = GptImportCredential | { apiKey: string; baseUrl: string };
export type ModelCatalogEntry = Pick<RuntimeModel, 'id' | 'name'> & { metadata?: ModelMetadata };
export interface RuntimeModelSettings {
  discoverModelCatalog(
    context: import('./common.js').RequestContext,
    credential: ModelCatalogCredential,
  ): Promise<ModelCatalogEntry[]>;
  testResponses(
    input: unknown,
  ): Promise<{ ok: boolean; httpStatus?: number; reason?: 'network' | 'protocol' }>;
  discoverGptModels(
    context: import('./common.js').RequestContext,
    credential: ModelCatalogCredential,
  ): Promise<string[]>;
  importGptModels(
    context: import('./common.js').RequestContext,
    input: { credential: GptImportCredential; models: string[] },
  ): Promise<{ added: number }>;
  list(
    context: import('./common.js').RequestContext,
  ): Promise<readonly RuntimeModelConfiguration[]>;
  save(
    context: import('./common.js').RequestContext,
    input: SaveRuntimeModelConfiguration,
  ): Promise<RuntimeModelConfiguration>;
  remove(
    context: import('./common.js').RequestContext,
    id: string,
    expectedRevision: number,
  ): Promise<void>;
  providers(
    context: import('./common.js').RequestContext,
  ): Promise<readonly RuntimeModelProvider[]>;
  providerModels(
    context: import('./common.js').RequestContext,
    id: string,
  ): Promise<readonly RuntimeModel[]>;
}

export interface ConfiguredModelSettings {
  modelProviderPresets(
    context: import('./common.js').RequestContext,
  ): Promise<readonly ModelProviderPreset[]>;
  configuredModelProviders(
    context: import('./common.js').RequestContext,
  ): Promise<readonly ConfiguredModelProvider[]>;
  saveConfiguredModelProvider(
    context: import('./common.js').RequestContext,
    input: SaveConfiguredModelProvider,
  ): Promise<ConfiguredModelProvider>;
  deleteConfiguredModelProvider(
    context: import('./common.js').RequestContext,
    id: string,
    expectedRevision: number,
  ): Promise<void>;
  discoverProviderCatalog(
    context: import('./common.js').RequestContext,
    input: ProviderCatalogDiscoveryInput,
  ): Promise<ProviderCatalogDiscoveryResult>;
  testProviderEndpoint(
    context: import('./common.js').RequestContext,
    input: ProviderEndpointTestInput,
  ): Promise<ProviderEndpointTestResult>;
}
