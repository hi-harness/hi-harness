import { z } from 'zod';
import type { JsonValue } from './common.js';

const text = z.string().trim().min(1).max(2000);
const copy = z.object({
  title: text,
  description: text,
  starterTitle: text.optional(),
  includes: z
    .array(z.tuple([text, text]))
    .max(10)
    .optional(),
  how: text.optional(),
});
export const ideaDefinitionSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  placements: z.array(z.enum(['ideas', 'inspiration', 'starters', 'create'])).min(1),
  icon: z.enum(['calendar', 'chat', 'file', 'check', 'shield', 'clock', 'ideas', 'globe', 'plus']),
  order: z.number().int(),
  defaultLocale: text,
  copy,
  translations: z
    .record(
      z.string(),
      copy.partial().extend({
        title: z.string().max(2000).optional(),
        description: z.string().max(2000).optional(),
        starterTitle: z.string().max(2000).optional(),
        how: z.string().max(2000).optional(),
        includes: z
          .array(z.tuple([z.string().max(2000), z.string().max(2000)]))
          .max(10)
          .optional(),
      }),
    )
    .optional(),
  selector: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/)
    .optional(),
  form: z.literal('goal').optional(),
});
export type IdeaDefinition = z.infer<typeof ideaDefinitionSchema>;
export type IdeaView = IdeaDefinition & { pluginId: string; activationId: string };
export const sourceKeysSchema = z
  .array(z.array(z.string().min(1).max(256)).min(1).max(12))
  .max(200);
export const startIdeaSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  activationId: z.string().min(1).max(128),
  selection: z.json(),
});
export const ideaStatusSchema = z.strictObject({
  activationId: z.string().min(1).max(128),
  sourceKeys: sourceKeysSchema,
});
/** Validate plugin-produced materials before the first draft or chat write. */
export const ideaPreparationSchema = z.union([
  z.strictObject({ draft: z.string().trim().min(1).max(64000) }),
  z.strictObject({
    items: z
      .array(
        z.strictObject({
          sourceKey: sourceKeysSchema.element,
          source: z.json(),
          title: z.string().trim().min(1).max(16000),
          message: z.string().trim().min(1).max(64000),
          constraints: z
            .strictObject({
              descriptionSuffix: z.string().max(16000),
              rules: z.array(text).max(20),
              scheduleSuffix: z.string().max(4000),
            })
            .optional(),
        }),
      )
      .min(1)
      .max(100),
  }),
]);
export interface IdeaMaterial<Source = JsonValue> {
  sourceKey: readonly string[];
  source: Source;
  title: string;
  message: string;
  constraints?: { descriptionSuffix: string; rules: string[]; scheduleSuffix: string } | undefined;
}
export type IdeaPreparation = { draft: string } | { items: readonly IdeaMaterial[] };
export type IdeaStartResult = { draft: string } | { conversationId: string; draftIds: string[] };
export type IdeaStatus = { id: string; state: string; goalId?: string } | null;
