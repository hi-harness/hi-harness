import type { createChatClient } from '@hh/client-sdk';
import type { SidechatWorkspace } from '@hh/contracts';

/** Only the lookups a create-time readiness check needs. */
export type ReadinessClient = Pick<
  ReturnType<typeof createChatClient>,
  'profiles' | 'harnessInstallation'
>;

export type RuntimeStatus = 'loading' | 'error' | 'loaded';

export async function readySidechatSources(
  client: ReadinessClient,
  sources: SidechatWorkspace['sources'],
) {
  const kinds = [...new Set(sources.map((source) => source.kind))];
  const profiles = await Promise.all(
    kinds.map(async (kind) => {
      if (kind === 'pi') {
        // A cached connection can outlive the Pi CLI. Older hosts may omit this API.
        const status = await client.harnessInstallation('pi').catch((error: unknown) => {
          if (error instanceof Error && error.message === 'not_found') return undefined;
          throw error;
        });
        if (status?.pi === false) return [];
      }
      return client.profiles(kind);
    }),
  );
  const readyIds = new Set(
    profiles
      .flat()
      .filter((profile) => profile.availability === 'ready')
      .map((profile) => profile.profileId),
  );
  return sources.filter((source) => readyIds.has(source.profileId));
}

/** Only the writes a new sidechat draft needs. */
export type DraftClient = Pick<
  ReturnType<typeof createChatClient>,
  'createHistoryDraft' | 'selectRuntime'
>;

/**
 * Creates the draft on the runtime the user picked and lets that runtime resolve its model, so
 * the composer shows the model the first turn will use instead of an empty selection.
 */
export async function createSidechatDraft(
  client: DraftClient,
  profileId: string,
  clientConversationId: string,
) {
  const draft = await client.createHistoryDraft(profileId, clientConversationId);
  // A draft may already carry a model, for example when Pi copied the current selection.
  if (draft.model) return draft;
  try {
    return await client.selectRuntime(draft.conversationId, { profileId });
  } catch {
    // Keep the draft: the service resolves the same default again when the first turn starts.
    return draft;
  }
}

/** Orders the picker by harness name, keeps the selection valid, and enables Create. */
export function sidechatCreateSources(
  sources: SidechatWorkspace['sources'],
  runtimeStatus: RuntimeStatus,
  chosenProfileId?: string,
) {
  // Only ready runtimes reach the picker. Name order keeps the default stable across machines
  // instead of following the host's profile registration order.
  const ordered = [...sources].sort(
    (left, right) =>
      left.kind.localeCompare(right.kind) || left.profileId.localeCompare(right.profileId),
  );
  const profileId = ordered.some((source) => source.profileId === chosenProfileId)
    ? (chosenProfileId as string)
    : (ordered[0]?.profileId ?? '');
  return {
    sources: ordered,
    profileId,
    canCreateChat: runtimeStatus === 'loaded' && Boolean(profileId),
  };
}
