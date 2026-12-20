import {
  dataScopeKey,
  type ConversationView,
  type RequestContext,
  type RuntimeHistoryPage,
} from '@hi-harness/contracts';
import type { RuntimeConversationOptions } from './chat-api.js';

// Native providers have page cursors, not a by-message lookup. Remember only where to
// re-read an image-bearing message, never its contents or an authorization decision.
export function createNativeImagePages(runtimes: RuntimeConversationOptions['runtimes']) {
  const pages = new Map<string, { cursor?: string; limit?: number }>();
  const key = (context: RequestContext, view: ConversationView, id: string) =>
    JSON.stringify([
      dataScopeKey(context.scope),
      context.principalId,
      view.conversationId,
      view.historySession?.profileId,
      view.historySession?.nativeSessionId,
      view.historySession?.nativeSessionVersion,
      id,
    ]);
  return {
    remember(
      context: RequestContext,
      view: ConversationView,
      page: RuntimeHistoryPage,
      cursor?: string,
      limit?: number,
    ) {
      for (const message of page.messages) {
        if (message.role !== 'assistant' || !message.text.includes('![')) continue;
        const id = key(context, view, message.id);
        // A full desktop refresh must not displace a more precise historical cursor.
        if (!limit && pages.get(id)?.limit) continue;
        pages.delete(id);
        if (pages.size >= 1024) pages.delete(pages.keys().next().value!);
        pages.set(id, { ...(cursor && { cursor }), ...(limit && { limit }) });
      }
    },
    async read(context: RequestContext, view: ConversationView, id: string) {
      const session = view.historySession;
      const location = pages.get(key(context, view, id));
      if (!session || session.summaryOnly || !location) return null;
      const page = await runtimes.readHistorySession(
        context,
        session.profileId,
        session.nativeSessionId,
        location.cursor,
        // Omitting a limit asks some providers for the entire transcript. Even if
        // the original view was unpaged, never repeat that scan for one image.
        location.limit ?? 200,
      );
      if (
        page.session.nativeSessionId !== session.nativeSessionId ||
        page.session.nativeSessionVersion !== session.nativeSessionVersion
      )
        return null;
      const message = page.messages.find((item) => item.id === id);
      if (message?.role !== 'assistant') return null;
      const kind = runtimes.list(context).find((p) => p.profileId === session.profileId)?.kind;
      if (!kind) return null;
      return {
        text: message.text,
        conversation: view,
        session: { kind, profileId: session.profileId, nativeSessionId: session.nativeSessionId },
        ...(page.session.cwd && { root: page.session.cwd }),
      };
    },
  };
}
