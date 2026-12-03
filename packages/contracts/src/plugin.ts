import { z } from 'zod';
import type { JsonValue, RequestContext } from './common.js';
import type { RunOwner } from './domain.js';

export type PluginCapability =
  | 'tools:register'
  | 'events:read'
  | 'channels:deliver'
  | 'channels:invoke'
  | 'channels:manage'
  | 'ideas:register'
  | 'http:register'
  | 'conversation:push'
  | 'prompt:transform'
  | 'storage:read'
  | 'storage:write'
  | 'storage:intercept'
  | 'secrets:manage';

export const pluginLocaleTagSchema = z
  .string()
  .max(64)
  .regex(/^[a-z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/);
export const pluginDisplayLocalizationSchema = z.strictObject({
  defaultLocale: pluginLocaleTagSchema,
  translations: z
    .record(
      pluginLocaleTagSchema,
      z.strictObject({
        name: z.string().max(100).optional(),
        description: z.string().max(1000).optional(),
      }),
    )
    .optional(),
});
export interface PluginDisplayLocalization {
  /** Language of the base name and description. */
  defaultLocale: string;
  translations?: Readonly<Record<string, { name?: string; description?: string }>>;
}

export type PluginManifest = ExecutablePluginManifest | import('./pet.js').PetPluginManifest;
export interface ExecutablePluginManifest {
  id: string;
  kind: 'channel' | 'runtime' | 'decision' | 'extension' | 'agent-definition' | 'storage';
  version: string;
  contractVersion: number;
  implementation: 'scaffold' | 'experimental' | 'implemented';
  capabilities?: readonly PluginCapability[];
  name?: string;
  description?: string;
  localization?: PluginDisplayLocalization;
  ui?: PluginUiDefinition;
}

export type PluginPlatform = 'desktop' | 'ios' | 'android';
/** Safe, serializable settings metadata. Never includes code or credentials. */
export interface DesktopDecisionContribution {
  providerId: string;
  label: string;
  description: string;
  labels?: Readonly<Record<string, string>>;
  authentication: 'token' | 'account' | 'none';
  loginProviderId?: string;
  /** Older installations saved this preset using a different provider and model. */
  previousPreset?: { providerId: string; model: string; keepEmptyForModel: string };
  defaultModel: string;
  defaultEndpoint?: string;
  modelOptional?: boolean;
}
export interface PluginUiContribution {
  id: string;
  label: string;
  labels?: Readonly<Record<string, string>>;
  kind: 'page' | 'slot';
  target: string;
  mode: 'append' | 'replace';
  replaces?: string;
  order?: number;
  layout?: 'document' | 'workspace';
  /** Built-in symbol or an allowlisted local plugin asset. */
  icon?: string;
}
export interface PluginUiDefinition {
  contractVersion: 1;
  /** Language of the default contribution labels, when declared. */
  defaultLocale?: string;
  /** Separate browser bundles per supported client; absence means unsupported. */
  entries: Readonly<Partial<Record<PluginPlatform, string>>>;
  /** Complete resource allowlist; hashes bind every asset to this installed version. */
  files: readonly { path: string; sha256: string }[];
  contributions: readonly PluginUiContribution[];
}
export interface PluginCatalogEntry {
  manifest: PluginManifest;
  enabledByConfiguration: boolean;
  configurationSource: 'file' | 'host';
  installation?: {
    state: 'unloaded' | 'loaded' | 'error';
    error?: string;
  };
}
export interface PluginUiView {
  pluginId: string;
  version: string;
  activationId: string;
  definition: Omit<PluginUiDefinition, 'entries'> & { entry: string };
}
export interface PluginUiSnapshot {
  ideas?: readonly import('./ideas.js').IdeaView[];
  revision: string;
  items: readonly PluginUiView[];
}

export interface PluginView {
  manifest: PluginManifest;
  state: 'registered' | 'enabling' | 'enabled' | 'disabling' | 'error';
  desiredEnabled: boolean;
  configurationSource: 'runtime' | 'file';
  config: Readonly<Record<string, JsonValue>>;
  grants: readonly PluginCapability[];
  storageCollections: readonly string[];
  routes: readonly { method: 'GET' | 'POST'; path: string }[];
  error?: string;
}

export interface PluginPrompt {
  /** Host-selected input for recall in an outer conversation, including event material. */
  recallInput?: { messageId: string; text: string };
  id: string;
  version: string;
  text: string;
  owner: RunOwner;
}
/** Retrieved data kept separate from user text until the host applies one injection budget. */
export interface PromptMemoryRecall {
  source: string;
  items: readonly {
    content: string;
    title?: string | undefined;
    readPath?: string | undefined;
    memoryId?: string | undefined;
    confidence?: number | undefined;
    /** Local date (YYYY-MM-DD) when the remembered matter happened or was mentioned. */
    occurredAt?: string | undefined;
  }[];
  partial: boolean;
  reason?: string | undefined;
}
export interface PluginPromptTransformResult {
  text: string;
  memoryRecall?: PromptMemoryRecall;
}
export interface PluginPromptResult extends PluginPrompt {
  memoryRecalls?: readonly PromptMemoryRecall[];
  applied: readonly { pluginId: string; version: string }[];
}
export interface PluginHttpRequest {
  context: RequestContext;
  query: Readonly<Record<string, string>>;
  body: JsonValue;
}
export interface PluginHttpResponse {
  status?: number;
  body: JsonValue;
}
/** Reserved contracts only. No registration or execution path exists in MVP. */
export interface FuturePluginHookMap {
  'goal.beforeExecute': { goalId: string; goalSessionId: string; generation: number };
  'run.beforeDispatch': { requestKey: string; owner: RunOwner; runtimeProfileId: string };
}
