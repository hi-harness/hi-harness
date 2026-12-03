import { countTokens, setMergeCacheSize } from 'gpt-tokenizer/encoding/o200k_base';

export type PromptTokenFields = ReadonlyArray<readonly [name: string, value: unknown]>;
export type PromptTokenEstimate = Record<string, { tokens: number; items?: number[] }>;
export interface PromptTokenRequest {
  id: number;
  fields: PromptTokenFields;
}
export interface PromptTokenResponse {
  id: number;
  estimate: PromptTokenEstimate | null;
}

// This is a local diagnostic over retained content. Do not keep prompt fragments in a BPE cache.
setMergeCacheSize(0);
const disallowedSpecial = new Set<string>();
const count = (value: unknown) =>
  countTokens(typeof value === 'string' ? value : (JSON.stringify(value) ?? ''), {
    disallowedSpecial,
  });

export function estimatePromptTokens(fields: PromptTokenFields): PromptTokenEstimate {
  return Object.fromEntries(
    fields.map(([name, value]) => {
      if (!Array.isArray(value)) return [name, { tokens: count(value) }];
      const items = value.map(count);
      return [name, { tokens: items.reduce((sum, tokens) => sum + tokens, 0), items }];
    }),
  );
}
