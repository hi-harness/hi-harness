import { z } from 'zod';

export const modelProtocolSchema = z.enum([
  'responses',
  'chat-completions',
  'anthropic-messages',
  'gemini',
]);
export const modelEndpointSchema = z.strictObject({
  protocol: modelProtocolSchema,
  baseUrl: z
    .string()
    .max(2048)
    .url()
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        /^https?:\/\//i.test(value) &&
        !/[?#\\\s]/.test(value) &&
        !url.username &&
        !url.password &&
        !value.split('/')[2]?.includes('@')
      );
    }),
  authHeader: z.enum(['authorization', 'x-api-key', 'x-goog-api-key']).optional(),
});
const effort = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const limit = z.number().int().positive().optional();
export const modelMetadataSchema = z
  .strictObject({
    contextWindow: limit,
    maxInputTokens: limit,
    maxOutputTokens: limit,
    reasoningEfforts: z.array(effort).max(32).optional(),
    defaultReasoningEffort: effort.optional(),
    capabilities: z
      .strictObject({
        toolCalling: z.boolean().optional(),
        imageInput: z.boolean().optional(),
        structuredOutput: z.boolean().optional(),
        reasoning: z.boolean().optional(),
      })
      .optional(),
  })
  .refine((m) => !m.contextWindow || !m.maxOutputTokens || m.maxOutputTokens < m.contextWindow)
  .refine(
    (m) =>
      !m.defaultReasoningEffort ||
      !m.reasoningEfforts ||
      m.reasoningEfforts.includes(m.defaultReasoningEffort),
  );
