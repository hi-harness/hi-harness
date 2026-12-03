import { ApplicationError, type AgentDefinition, type RequestContext } from '@hh/contracts';
import type { ConversationService } from '@hh/conversations';
import { setCommunicationLanguage } from '@hh/context';
import { createCommunicationLanguageTool } from '@hh/tools';

export function communicationLanguageTool(
  agent: (
    context: RequestContext,
  ) => Promise<Pick<AgentDefinition, 'workspace' | 'initialDisplayLanguage'>>,
  conversations: () => Pick<ConversationService, 'get' | 'humanInputsForRun'>,
) {
  return createCommunicationLanguageTool(async (context, origin, language, quote) => {
    const store = conversations();
    const current = await store.get(context, origin.conversationId);
    if (
      (current.purpose === 'history' && current.sidechatOrigin !== 'hh') ||
      origin.freshBackground
    )
      throw new ApplicationError('forbidden', 'A direct user instruction is required.');
    const messages = await store.humanInputsForRun(context, current.conversationId, origin.runId);
    if (!messages.some((message) => (message.displayText ?? message.text).includes(quote)))
      throw new ApplicationError(
        'forbidden',
        "Quote the user's own instruction from the current turn.",
      );
    await setCommunicationLanguage(await agent(context), language);
  });
}
