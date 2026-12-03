import { z } from 'zod';
import type { ToolDefinition } from './domain.js';

export const EventDispatchSchema = z.strictObject({
  routes: z.array(
    z.strictObject({
      target: z.string().min(1),
      eventIds: z.array(z.string().min(1)).min(1),
      summary: z.string().trim().min(1).max(4096),
    }),
  ),
  noAction: z.array(z.string().min(1)),
});
export type EventDispatch = z.infer<typeof EventDispatchSchema>;

export const eventDispatchTool: ToolDefinition = {
  name: 'events_submit_routes',
  description:
    'Commit this batch once. Group related events by target. Account for every input event, using noAction for events that require no handoff.',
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
