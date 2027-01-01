import type { ModelCatalogMetadataEntry, ModelMetadata } from '@hi-harness/contracts';

// Vendor IDs and snapshots are explicit. Private names, fine-tunes and future versions stay unknown.
export const standardModelCatalog: readonly ModelCatalogMetadataEntry[] = [
  {
    presetId: 'openai',
    model: 'gpt-4.1',
    aliases: ['gpt-4.1-2025-04-14'],
    metadata: {
      contextWindow: 1047576,
      maxOutputTokens: 32768,
      capabilities: {
        imageInput: true,
        toolCalling: true,
        structuredOutput: true,
        reasoning: false,
      },
    },
  },
  {
    presetId: 'openai',
    model: 'gpt-4o',
    aliases: ['gpt-4o-2024-11-20'],
    metadata: { contextWindow: 128000, maxOutputTokens: 16384 },
  },
  {
    presetId: 'openai',
    model: 'gpt-5.4',
    aliases: ['gpt-5.4-2026-03-05'],
    metadata: {
      contextWindow: 1050000,
      maxOutputTokens: 128000,
      capabilities: {
        reasoning: true,
        toolCalling: true,
        imageInput: true,
        structuredOutput: true,
      },
    },
  },
  {
    presetId: 'anthropic',
    model: 'claude-sonnet-4-6',
    metadata: {
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      capabilities: { reasoning: true, imageInput: true, toolCalling: true },
    },
  },
  {
    presetId: 'google',
    model: 'gemini-2.5-flash',
    metadata: { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  },
  {
    presetId: 'google',
    model: 'gemini-2.5-pro',
    metadata: { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  },
];
export function standardModelMetadata(
  vendor: string | undefined,
  id: string,
): ModelMetadata | undefined {
  return standardModelCatalog.find(
    (entry) => entry.presetId === vendor && (entry.model === id || entry.aliases?.includes(id)),
  )?.metadata;
}
