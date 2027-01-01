import { z } from 'zod';
import { ApplicationError, type ToolDefinition, type ToolService } from '@hi-harness/contracts';
import type { ChatService, ConversationService } from '@hi-harness/conversations';

export interface SidechatSelfSettleDeps {
  mainConversation: ChatService['mainConversation'];
  selfSettle: ConversationService['selfSettle'];
}

const definition: ToolDefinition = {
  name: 'settle_conversation',
  description:
    'Mark this conversation as settled once the current run finishes. Only call it when the user explicitly says this conversation is done ("we are done here", "settle this"). A run that fails or is stopped stays active, and later messages bring the conversation back. Not available in Main Chat.',
  inputSchema: z.toJSONSchema(z.strictObject({}), {
    target: 'draft-7',
  }) as ToolDefinition['inputSchema'],
};

export function createSidechatSelfSettleToolService(deps: SidechatSelfSettleDeps): ToolService {
  return {
    async list() {
      return [definition];
    },
    async invoke(context, invocation) {
      if (invocation.name !== 'settle_conversation')
        throw new ApplicationError('not_found', `Unknown tool: ${invocation.name}`);
      const { origin } = invocation;
      if (!origin || origin.runId !== invocation.runId || !origin.conversationId)
        throw new ApplicationError('unavailable', 'Settle requires a verified conversation run');
      const main = await deps.mainConversation(context);
      if (origin.conversationId === main.conversationId)
        throw new ApplicationError('invalid_request', 'Main Chat cannot be settled');
      await deps.selfSettle(context, {
        conversationId: origin.conversationId,
        runId: origin.runId,
      });
      return {
        callId: invocation.callId,
        isError: false,
        output: { ok: true, conversationId: origin.conversationId },
      };
    },
  };
}
