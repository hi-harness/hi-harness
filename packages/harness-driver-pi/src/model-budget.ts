import type { CustomModel } from '@hi-harness/harness-adapter/driver';

// Pi's ProviderChatModelConfig requires both numbers. Use a small operating budget
// for unknown capacities and leave at least half of a small window for the prompt.
const UNKNOWN_MODEL_CONTEXT_WINDOW_BUDGET = 16_384;
const UNKNOWN_MODEL_MAX_OUTPUT_BUDGET = 4_096;

export function piModelBudget(model: CustomModel) {
  const contextWindow = model.contextWindow ?? UNKNOWN_MODEL_CONTEXT_WINDOW_BUDGET;
  return {
    contextWindow,
    maxTokens:
      model.maxOutputTokens ??
      Math.max(1, Math.min(UNKNOWN_MODEL_MAX_OUTPUT_BUDGET, Math.floor(contextWindow / 2))),
  };
}
