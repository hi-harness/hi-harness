import { z } from 'zod';
import type { CustomModel, HarnessModel, ModelSelection } from './api.js';

export class ModelSwitchBusyError extends Error {
  constructor() {
    super('Session busy. Wait for the current turn to finish before switching models.');
    this.name = 'ModelSwitchBusyError';
  }
}

const identifier = z
  .string()
  .min(1)
  .refine((value) => Boolean(value.trim()))
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
export const modelSelectionSchema = z.strictObject({
  id: identifier,
  provider: identifier.optional(),
  reasoningEffort: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .optional(),
});
const customModelCompatSchema = z.strictObject({
  supportsReasoningEffort: z.boolean().optional(),
  thinkingFormat: z
    .enum(['openai', 'openrouter', 'deepseek', 'together', 'zai', 'qwen', 'qwen-chat-template'])
    .optional(),
});
const customSchema = modelSelectionSchema
  .extend({
    provider: z.string().regex(/^hh-[a-zA-Z0-9_-]{1,100}$/),
    name: identifier.optional(),
    protocol: z.enum(['responses', 'chat-completions', 'anthropic-messages', 'gemini']),
    authHeader: z.enum(['authorization', 'x-api-key', 'x-goog-api-key']).optional(),
    maxInputTokens: z.number().int().positive().optional(),
    reasoningEfforts: z
      .array(modelSelectionSchema.shape.reasoningEffort.unwrap())
      .max(32)
      .optional(),
    defaultReasoningEffort: modelSelectionSchema.shape.reasoningEffort,
    capabilities: z
      .strictObject({
        toolCalling: z.boolean().optional(),
        imageInput: z.boolean().optional(),
        structuredOutput: z.boolean().optional(),
        reasoning: z.boolean().optional(),
      })
      .optional(),
    baseUrl: z
      .string()
      .url()
      .refine((value) => {
        if (!URL.canParse(value)) return false;
        const url = new URL(value);
        return (
          ['http:', 'https:'].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      }),
    apiKey: z.string().min(1).max(16384).optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    reasoning: z.boolean().optional(),
    compat: customModelCompatSchema.optional(),
  })
  .superRefine((model, ctx) => {
    const hasCompat =
      model.compat !== undefined &&
      (model.compat.supportsReasoningEffort !== undefined ||
        model.compat.thinkingFormat !== undefined);
    if (hasCompat && model.reasoning !== true) {
      ctx.addIssue({
        code: 'custom',
        path: ['compat'],
        message: 'Custom model compat reasoning options require reasoning: true',
      });
    }
    if (
      model.defaultReasoningEffort &&
      !model.reasoningEfforts?.includes(model.defaultReasoningEffort)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['defaultReasoningEffort'],
        message: 'Unsupported reasoning effort',
      });
    if (model.protocol !== 'chat-completions' && model.compat?.thinkingFormat !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['compat', 'thinkingFormat'],
        message: 'compat.thinkingFormat is only supported for chat-completions models',
      });
    }
  });
export function customModels(
  input: readonly CustomModel[] = [],
  responsesOnly = false,
): CustomModel[] {
  const result = z.array(customSchema).parse(input) as CustomModel[];
  const providers = new Set<string>();
  for (const model of result) {
    if (providers.has(model.provider)) throw new Error('Duplicate custom model provider');
    providers.add(model.provider);
    if (responsesOnly && model.protocol !== 'responses')
      throw new Error('Codex custom models require the Responses protocol');
  }
  return result;
}
export function customCatalog(models: readonly CustomModel[]): HarnessModel[] {
  return models.map(({ id, provider, name }) => ({
    id,
    provider,
    name: name ?? id,
    source: 'custom',
  }));
}
export const nativeModelRef = (model: ModelSelection) =>
  model.provider ? model.provider + '/' + model.id : model.id;
