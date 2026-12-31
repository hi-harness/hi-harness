import { z } from 'zod';

export const EventSearchQuerySchema = z
  .strictObject({
    source: z
      .strictObject({
        pluginId: z.string().min(1).optional(),
        connectionId: z.string().min(1).optional(),
        app: z.string().min(1).optional(),
        conversationId: z.string().trim().min(1).max(512).optional(),
      })
      .refine((s) => !s.conversationId || (s.app && s.connectionId), {
        message: 'Conversation requires app and connectionId',
      })
      .optional(),
    query: z.string().min(1).max(1000).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).optional(),
  })
  .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to), {
    message: 'from must not be later than to',
  });
export type EventSearchQuery = z.infer<typeof EventSearchQuerySchema>;
