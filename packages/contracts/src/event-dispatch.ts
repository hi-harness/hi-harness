import { z } from 'zod';
import type { ToolDefinition } from './domain.js';

// Half-open UTF-16 offsets in the same body representation used by events_search.
export interface EventPassage {
  eventId: string;
  field: 'body';
  start: number;
  end: number;
}

export const EventDispatchSchema = z.strictObject({
  routes: z.array(
    z.strictObject({
      target: z.string().min(1),
      eventIds: z.array(z.string().min(1)).min(1),
      summary: z.string().trim().min(1).max(4096),
      quote: z
        .strictObject({
          eventId: z.string().min(1),
          text: z.string().min(1).max(256),
        })
        .optional(),
    }),
  ),
  noAction: z.array(z.string().min(1)),
});
export type EventDispatch = z.infer<typeof EventDispatchSchema>;

/** Only the host can turn a proposed quote into a durable passage. */
export type ResolvedDispatch = {
  routes: (Omit<EventDispatch['routes'][number], 'quote'> & { passage?: EventPassage })[];
  noAction: string[];
};

export const eventDispatchTool: ToolDefinition = {
  name: 'events_submit_routes',
  description:
    'Commit this batch once. Group related events by target. Account for every input event, using noAction for events that require no handoff. Optionally quote a unique verbatim phrase from a routed event body.',
  inputSchema: z.toJSONSchema(EventDispatchSchema, {
    target: 'draft-7',
  }) as ToolDefinition['inputSchema'],
};

export const EventMaterialReadSchema = z.strictObject({
  path: z.string().min(1),
  line: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
  search: z.string().min(1).max(1024).optional(),
});
export type EventMaterialReader = (query: z.infer<typeof EventMaterialReadSchema>) => Promise<{
  content: string;
  next: { line: number; offset: number } | null;
}>;

export const eventMaterialReadTool: ToolDefinition = {
  name: 'events_read_material',
  description:
    'Read or search this event window’s JSONL file. Use the exact supplied path. Lines start at 1. For the next page reuse the returned line and character offset, keeping the same search if supplied.',
  inputSchema: z.toJSONSchema(EventMaterialReadSchema, {
    target: 'draft-7',
  }) as ToolDefinition['inputSchema'],
};

export const eventDispatchTools = [eventDispatchTool, eventMaterialReadTool];
