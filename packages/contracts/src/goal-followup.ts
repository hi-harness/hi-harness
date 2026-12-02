import { z } from 'zod';
import { ScheduleRuleSchema } from './schedule.js';

const text = z.string().trim().min(1).max(16000);
const trackingSchema = z.strictObject({
  sources: z
    .array(
      z.strictObject({
        ref: text.max(2000),
        finding: text.max(2000),
        retrieval: text.max(2000),
      }),
    )
    .max(20),
  method: text.max(4000),
  blockers: z.array(text.max(1000)).max(20),
});
export const FollowupPlanSchema = z.strictObject({
  summary: text.max(1000),
  description: text,
  rules: z.array(text.max(2000)).min(1).max(20),
  evidenceRefs: z.array(text.max(2000)).max(30),
  // Older persisted plans have no collection assessment; they must be prepared again.
  tracking: trackingSchema.optional(),
  schedule: z
    .strictObject({
      label: text.max(200),
      rule: ScheduleRuleSchema,
      timezone: text.max(100),
    })
    .nullable(),
});
export type FollowupPlan = z.infer<typeof FollowupPlanSchema>;
export interface GoalFollowupDraft<Source> {
  pluginId?: string;
  ideaId?: string;
  constraints?: import('./ideas.js').IdeaMaterial['constraints'];
  draftId: string;
  revision: number;
  conversationId: string;
  title: string;
  source: Source;
  state: 'preparing' | 'ready' | 'confirming' | 'confirmed';
  plan?: FollowupPlan;
  goalId?: string;
  confirmationRevision?: number;
}
export const PrepareFollowupSchema = FollowupPlanSchema.extend({
  tracking: trackingSchema,
  draftId: text.max(200),
  expectedRevision: z.int().min(1),
});
export type PrepareFollowup = z.infer<typeof PrepareFollowupSchema>;
