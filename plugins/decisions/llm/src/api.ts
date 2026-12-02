import type { DecisionHttpConfig } from '@hh/plugin-sdk';

export interface LlmDecisionConfig extends DecisionHttpConfig {
  model: string;
  /** Defaults to 4096. The model must support the configured output limit. */
  maxOutputTokens?: number | undefined;
}
