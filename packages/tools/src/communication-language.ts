import { z } from 'zod';
import {
  ApplicationError,
  type JsonValue,
  type RequestContext,
  type ToolOrigin,
} from '@hh/contracts';
import type { ToolService } from './api.js';

const choice = z.strictObject({
  language: z
    .string()
    .trim()
    .max(100)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}<>]+$/u, 'Use a single plain-text language name.')
    .nullable(),
  userQuote: z.string().trim().min(1).max(2000),
});

export function createCommunicationLanguageTool(
  apply: (
    context: RequestContext,
    origin: ToolOrigin,
    language: string | null,
    userQuote: string,
  ) => Promise<void>,
): ToolService {
  const definition = {
    name: 'set_communication_language',
    description:
      "Only for an explicit request to set, change, or clear the user's lasting communication language. Pass the language name (null to clear) and quote the user's own instruction verbatim in userQuote. Never call for a one-off translation, a current-answer language, inferred habits, or an interface setting. Use this tool in Main, Goal, or HH-managed native chats for the user’s own instruction on the current turn. The host updates the PA profile and companion files. Confirm a change was saved only after success.",
    inputSchema: z.toJSONSchema(choice, { target: 'draft-7' }) as JsonValue,
  };
  return {
    async list() {
      return [definition];
    },
    async invoke(context, invocation) {
      const result = (output: JsonValue, isError = false) => ({
        callId: invocation.callId,
        isError,
        output,
      });
      if (invocation.name !== definition.name) return result({ error: 'unknown_tool' }, true);
      const input = choice.safeParse(invocation.input);
      if (!input.success) return result({ error: 'invalid_input' }, true);
      if (!invocation.origin) return result({ error: 'managed_run_required' }, true);
      try {
        await apply(context, invocation.origin, input.data.language, input.data.userQuote);
        return result({ status: 'saved', language: input.data.language });
      } catch (error) {
        if (error instanceof ApplicationError)
          return result({ error: error.code, message: error.message }, true);
        throw error;
      }
    },
  };
}
