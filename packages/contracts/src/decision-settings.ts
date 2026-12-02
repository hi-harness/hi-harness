import type { RequestContext } from './common.js';
import type { DesktopDecisionContribution } from './plugin.js';

export interface DecisionModelConfiguration {
  revision: number | null;
  enabled: boolean;
  provider: string;
  endpoint: string;
  model: string;
  hasApiKey: boolean;
  inherited: boolean;
}
export interface SaveDecisionModelConfiguration {
  expectedRevision: number | null;
  enabled: boolean;
  provider: string;
  endpoint: string;
  model: string;
  /** Omission preserves a credential only for the same provider and endpoint. */
  apiKey?: string;
}
export interface DecisionModelSettings {
  get(context: RequestContext): Promise<DecisionModelConfiguration>;
  providers(context: RequestContext): Promise<readonly DesktopDecisionContribution[]>;
  ollamaModels(context: RequestContext, endpoint: string): Promise<string[]>;
  save(
    context: RequestContext,
    input: SaveDecisionModelConfiguration,
  ): Promise<DecisionModelConfiguration>;
  test(
    context: RequestContext,
    input: SaveDecisionModelConfiguration,
  ): Promise<{ ok: boolean; reason?: string; httpStatus?: number }>;
}
