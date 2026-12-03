import type { RequestContext } from './common.js';
import type { DesktopDecisionContribution } from './plugin.js';

export interface EventProcessingSettings {
  mode: 'main' | 'dedicated' | 'collect';
  intervalMinutes: 5 | 15 | 30 | 60;
  revision: number | null;
}
export type SaveEventProcessingSettings = Omit<EventProcessingSettings, 'revision'> & {
  expectedRevision: number | null;
};
export interface DecisionModelConfiguration {
  processing?: EventProcessingSettings;
  mainUnavailable?: string;
  dedicatedConfigured?: boolean;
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
  saveProcessing?(
    context: RequestContext,
    input: SaveEventProcessingSettings,
  ): Promise<DecisionModelConfiguration>;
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
