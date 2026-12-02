import { z } from 'zod';
import type { JsonValue } from './common.js';

export const questionnaireTemplateId = 'ask-user-input-questionnaire';
export const genericFormTemplateId = '7647128045939851276';
export const genericFormSchema = z.strictObject({
  formTitle: z.string(),
  canSkip: z.boolean().optional(),
  formSubtitle: z.string().optional(),
  questionList: z
    .array(
      z.strictObject({
        id: z.string(),
        questionType: z.enum(['single', 'multiple', 'input', 'textarea', 'date']),
        title: z.string(),
        description: z.string().optional(),
        placeholder: z.string().optional(),
        value: z.string().optional(),
        values: z.array(z.string()).optional(),
        options: z
          .array(
            z.strictObject({
              label: z.string(),
              value: z.string(),
              disabled: z.boolean().optional(),
            }),
          )
          .optional(),
        startValue: z.string().optional(),
        endValue: z.string().optional(),
      }),
    )
    .optional(),
});

const object = z.record(z.string(), z.json());
export const interactionLockSchema = z.strictObject({
  disableInput: z.boolean().optional(),
  disallowSkip: z.boolean().optional(),
});
export const cardPayloadSchema = z.object({
  cardId: z.string().min(1),
  templateId: z.string().min(1),
  template: object,
  initData: object,
  subject: z.string(),
  summary: z.string(),
  interactionLock: interactionLockSchema.optional(),
});
export type CardPayload = z.infer<typeof cardPayloadSchema>;
export const cardResponseSchema = z.strictObject({
  runId: z.string().min(1),
  callId: z.string().min(1),
  cardId: z.string().min(1),
  action: z.enum(['submit', 'skip']),
  data: object,
});
export interface CardResponse {
  runId: string;
  callId: string;
  cardId: string;
  action: 'submit' | 'skip';
  data: Record<string, JsonValue>;
}
export interface ChatCard {
  runId: string;
  callId: string;
  payload: CardPayload;
  response?: CardResponse;
}

/** Read the host card receipt from a structured tool result or its text transport. */
export function parseCardResult(name: string, raw: unknown): CardPayload | undefined {
  if (name !== 'request_output') return undefined;
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.output !== undefined) {
    if (record.status !== undefined && record.status !== 'written') return undefined;
    return parseCardResult(name, record.output);
  }
  if (record.details !== undefined) return parseCardResult(name, record.details);
  if (Array.isArray(record.content)) {
    const text = record.content.find((block) => block?.type === 'text');
    return text ? parseCardResult(name, text.text) : undefined;
  }
  if (record.status !== 'delivered') return undefined;
  const parsed = cardPayloadSchema.safeParse(record.card);
  return parsed.success ? parsed.data : undefined;
}

/** Preserve the card response wire marker; escape delimiters inside user-entered strings. */
export function cardResponseText(response: CardResponse): string {
  const visible = response.action === 'skip' ? '已跳过卡片' : '已提交卡片';
  const json = JSON.stringify({ cardId: response.cardId, data: response.data })
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e');
  return `${visible}\n<!-- a2ui-response:${json} -->`;
}
