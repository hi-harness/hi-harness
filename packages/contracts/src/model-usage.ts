import type { RunTrigger } from './chat.js';

/** Counts are observed, never estimated. Cache and reasoning are subsets. */
export interface ModelTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningOutputTokens?: number;
}
export const modelUsageScenarios = [
  'main_chat',
  'side_chat',
  'goal_chat',
  'event_decision',
  'memory_generation',
  'memory_graph',
] as const;
export type ModelUsageScenario = (typeof modelUsageScenarios)[number];
export const modelUsageSources = ['user', 'background', 'unknown'] as const;
export type ModelUsageSource = (typeof modelUsageSources)[number];

/** Trigger classification is independent of conversation purpose. Missing evidence stays unknown. */
export function modelUsageSourceForTrigger(trigger: RunTrigger | undefined): ModelUsageSource {
  switch (trigger?.kind) {
    case 'human':
    case 'session':
      return 'user';
    case 'platform':
      return trigger.userAction === 'task_confirmation' ||
        trigger.userAction === 'goal_edit' ||
        trigger.userAction === 'task_edit' ||
        trigger.userAction === 'restart_reply' ||
        trigger.userAction === 'reply_reminder'
        ? 'user'
        : 'background';
    case 'event':
      return 'background';
    default:
      return 'unknown';
  }
}
export interface ModelUsageQuery {
  source?: ModelUsageSource;
  startDate: string;
  endDate: string;
  /** Minutes east of UTC, supplied by the client for calendar-day boundaries. */
  utcOffsetMinutes: number;
}
export interface ModelUsageTotals {
  calls: number;
  usageCalls: number;
  cacheCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningOutputTokens: number | null;
  cacheEligibleInputTokens: number | null;
  cacheHitRate: number | null;
}
export type ModelUsageStage =
  | ModelUsageScenario
  | 'memory_recall'
  | 'memory_embedding'
  | 'subagent';
export interface ModelUsageGroup {
  stage: ModelUsageStage;
  scenario: ModelUsageScenario;
  sessionId: string;
  title: string;
  model: string | null;
  provider: string | null;
  totals: ModelUsageTotals;
}
export interface ModelUsageReport {
  query: ModelUsageQuery;
  totals: ModelUsageTotals;
  scenarios: { scenario: ModelUsageScenario; totals: ModelUsageTotals }[];
  days: { date: string; scenarios: { scenario: ModelUsageScenario; totals: ModelUsageTotals }[] }[];
  groups: ModelUsageGroup[];
}
export interface ModelUsageReader {
  report(
    context: import('./common.js').RequestContext,
    query: ModelUsageQuery,
  ): Promise<ModelUsageReport>;
}

export interface ModelUsageOperationQuery extends ModelUsageQuery {
  scenario?: ModelUsageScenario;
  sessionId?: string;
  stage?: ModelUsageStage;
}

export interface ModelUsageCall {
  id: string;
  capturedAt: string;
  finishedAt: string;
  status: 'completed' | 'incomplete' | 'failed';
  httpStatus?: number;
  finishReason?: string;
  usage: ModelTokenUsage | null;
  response?: PromptCaptureSummary;
}

export interface ModelUsageOperation {
  id: string;
  occurredAt: string;
  scenario: ModelUsageScenario;
  stage: ModelUsageStage;
  sessionId: string;
  title: string;
  trigger?: { kind: import('./chat.js').RunTrigger['kind']; summary?: string };
  model: string | null;
  provider: string | null;
  usage: ModelTokenUsage | null;
  prompts: PromptCaptureSummary[];
  calls?: ModelUsageCall[];
}

export type PromptCaptureSource =
  | 'hh_input'
  | 'hh_steer'
  | 'model_request'
  | 'provider_request'
  | 'provider_response';
export interface PromptCaptureSummary {
  id: string;
  capturedAt: string;
  source: PromptCaptureSource;
  sections: { name: string; bytes: number }[];
}
export interface PromptCapture extends PromptCaptureSummary {
  observationId: string;
  content: Record<string, string>;
}
export interface PromptCaptureSettings {
  enabled: boolean;
  retentionDays: number;
  maxTotalBytes: number;
  maxCaptureBytes: number;
}
export interface ModelObservationReader {
  operations(
    context: import('./common.js').RequestContext,
    query: ModelUsageOperationQuery,
  ): Promise<{ items: ModelUsageOperation[]; hasMore: boolean }>;
  settings(
    context: import('./common.js').RequestContext,
    enabled?: boolean,
  ): Promise<PromptCaptureSettings>;
  prompt(context: import('./common.js').RequestContext, id: string): Promise<PromptCapture>;
}
