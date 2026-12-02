import { countTokens, setMergeCacheSize } from 'gpt-tokenizer/encoding/o200k_base';
import type { MemoryRequest, MemorySource } from './generation-api.js';

export const maxInputTokens = 100_000;
// Reserve capacity for the generated reply and the provider's message framing.
const outputTokens = 8192;
const framingTokens = 1024;

// The tokenizer handles private source material. Do not retain text in a process-wide cache.
setMergeCacheSize(0);
const disallowedSpecial = new Set<string>();
const count = (text: string) => countTokens(text, { disallowedSpecial });

export function memoryInputBudget(contextWindow: number) {
  return Math.min(maxInputTokens, contextWindow - outputTokens - framingTokens);
}

/** 记忆生成/裁定的统一 prompt：固定规则 + JSON Schema + 请求载荷。 */
export function memoryGenerationPrompt(request: MemoryRequest): string {
  return [
    request.systemPrompt,
    '只输出一个符合下方 JSON Schema 的 JSON 对象，不要 Markdown 围栏，不要解释。',
    `<output-schema>\n${JSON.stringify(request.outputSchema)}\n</output-schema>`,
    `<input>\n${JSON.stringify({
      environment: request.environment,
      ...(request.existingContext ? { existingContext: request.existingContext } : {}),
      events: request.events,
      sessions: request.sessions,
      ...(request.adjudication ? { adjudication: request.adjudication } : {}),
    })}\n</input>`,
  ].join('\n\n');
}

// Count serialized sources separately so packing can reuse each count. The comma
// covers array separators; source contents that resemble special tokens are literal text.
export function estimateMemorySourceTokens(source: MemorySource) {
  return count(JSON.stringify(source) + ',');
}

export function estimateMemoryInputTokens(request: MemoryRequest) {
  return (
    count(memoryGenerationPrompt({ ...request, events: [], sessions: [] })) +
    request.events.reduce((total, source) => total + estimateMemorySourceTokens(source), 0) +
    request.sessions.reduce((total, source) => total + estimateMemorySourceTokens(source), 0)
  );
}
