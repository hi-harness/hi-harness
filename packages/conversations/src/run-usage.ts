import {
  dataScopeKey,
  modelUsageSourceForTrigger,
  type ConversationView,
  type RequestContext,
} from '@hh/contracts';
import type { ModelUsageService, UsageObservationInput } from '@hh/model-usage';
import type {
  ChatStore,
  NativeConversationRunLedger,
  PendingConversationUsage,
} from '@hh/storage/chat-storage';

const retryDelayMs = 5_000;
const pageSize = 100;

export function createRunUsageProjector(
  chats: ChatStore,
  persist: NonNullable<ModelUsageService['persist']>,
  onError: (context: RequestContext, error: unknown) => void,
) {
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const draining = new Map<string, Promise<void>>();
  let closed = false;

  const scopeKey = (context: RequestContext) =>
    JSON.stringify([dataScopeKey(context.scope), context.principalId]);

  function retry(context: RequestContext) {
    if (closed || retries.has(scopeKey(context))) return;
    const key = scopeKey(context);
    const timer = setTimeout(() => {
      // Keep the retry registered until a new drain starts, even if this one is still busy.
      void Promise.resolve(draining.get(key)).then(() => resume(context));
    }, retryDelayMs);
    timer.unref();
    retries.set(key, timer);
  }

  function failed(context: RequestContext, error: unknown): void {
    retry(context);
    try {
      onError(context, error);
    } catch {
      // The committed Run and its pending usage survive a failing observer.
    }
  }

  async function flushRun(context: RequestContext, runId: string): Promise<void> {
    if (closed) return;
    try {
      const candidate = await chats.read(context, async (tx) => {
        const pending = await tx.get<PendingConversationUsage>('conversation-usage-outbox', runId);
        if (pending?.value.principalId !== context.principalId) return null;
        const ledger = await tx.get<NativeConversationRunLedger>('conversation-runs', runId);
        if (ledger?.value.principalId !== context.principalId) return null;
        const detail = await tx.runDetail(runId);
        if (!detail) throw new Error('Conversation usage run detail is missing');
        const { run, session } = detail.value;
        const conversation =
          pending.value.conversation ??
          (await tx.get<ConversationView>('conversation-views', run.conversationId))?.value;
        if (!conversation || conversation.conversationId !== run.conversationId)
          throw new Error('Conversation usage identity is missing');
        const observation: UsageObservationInput = {
          id: 'run:' + runId,
          source: modelUsageSourceForTrigger(run.trigger),
          scenario:
            conversation.purpose === 'goal'
              ? 'goal_chat'
              : conversation.purpose === 'history'
                ? 'side_chat'
                : 'main_chat',
          sessionId: conversation.conversationId,
          title: conversation.title,
          ...(session.model ? { model: session.model.id, provider: session.model.provider } : {}),
          occurredAt: run.startedAt,
          sequence: pending.value.sequence,
          ...(run.tokenUsage ? { usage: run.tokenUsage } : {}),
        };
        return { pending, observation };
      });
      if (!candidate) return;
      const { pending, observation } = candidate;
      await persist(context, observation);
      const acknowledged = await chats.write(context, (tx) =>
        tx.acknowledgeRunUsage(runId, pending.value.sequence, pending.revision),
      );
      if (!acknowledged) retry(context);
    } catch (error) {
      failed(context, error);
    }
  }

  async function scan(context: RequestContext) {
    let cursor: string | undefined;
    do {
      const page = await chats.read(context, (tx) =>
        tx.pendingRunUsage({ limit: pageSize, ...(cursor === undefined ? {} : { cursor }) }),
      );
      for (const row of page.items)
        if (row.value.principalId === context.principalId) await flushRun(context, row.id);
      cursor = page.nextCursor;
    } while (cursor !== undefined && !closed);
  }

  function resume(context: RequestContext): Promise<void> {
    if (closed) return Promise.resolve();
    const key = scopeKey(context);
    const current = draining.get(key);
    if (current) return current;
    const timer = retries.get(key);
    if (timer) clearTimeout(timer);
    retries.delete(key);
    const next = scan(context)
      .catch((error) => failed(context, error))
      .finally(() => draining.delete(key));
    draining.set(key, next);
    return next;
  }

  return {
    flushRun,
    resume,
    async close() {
      closed = true;
      for (const timer of retries.values()) clearTimeout(timer);
      retries.clear();
      await Promise.all(draining.values());
    },
  };
}
