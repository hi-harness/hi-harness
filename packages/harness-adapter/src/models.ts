import { z } from 'zod';
import type { CustomModel, HarnessModel, ModelSelection } from './api.js';

const identifier = z
  .string()
  .min(1)
  .refine((value) => Boolean(value.trim()))
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
export const modelSelectionSchema = z.strictObject({
  id: identifier,
  provider: identifier.optional(),
});
const customSchema = modelSelectionSchema.extend({
  provider: z.string().regex(/^hh-[a-zA-Z0-9_-]{1,100}$/),
  name: identifier.optional(),
  protocol: z.enum(['responses', 'chat-completions']),
  baseUrl: z
    .string()
    .url()
    .refine((value) => {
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
