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
