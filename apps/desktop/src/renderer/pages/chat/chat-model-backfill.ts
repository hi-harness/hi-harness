import { useEffect, useRef, type RefObject } from 'react';
import type { ChatSnapshot } from '@hi-harness/contracts';
import type { client } from '../../host/chat-client.js';
import { modelBaseKey } from '../models/model-catalog.js';
import type { Catalog } from '../models/use-runtime-catalogs.js';

export function useChatModelBackfill({
  identity,
  chat,
  profileId,
  hidden,
  switching,
  selectionPending,
  sending,
  catalog,
  modelSettingsRevision,
  ensureCatalog,
  selectRuntime,
  refresh,
}: {
  identity: string | null;
  chat: ChatSnapshot | undefined;
  profileId: string;
  hidden: boolean;
  switching: boolean;
  selectionPending: RefObject<boolean>;
  sending: RefObject<boolean>;
  catalog: Catalog | undefined;
  modelSettingsRevision: number;
  ensureCatalog(profileId: string, retry: boolean): Promise<void>;
  selectRuntime: typeof client.selectRuntime;
  refresh(): void;
}) {
  const attempts = useRef(new Map<string, string>());
  const lastRefresh = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!chat) return;
    const owner = JSON.stringify([identity, chat.conversationId, chat.profileId]);
    if (chat.model) attempts.current.delete(owner);
    if (
      hidden ||
      chat.profileId !== profileId ||
      switching ||
      selectionPending.current ||
      sending.current ||
      !catalog ||
      catalog.profileId !== profileId
    )
      return;

    if (chat.model) {
      if (!catalog.live && !catalog.error) return;
      const model = chat.model;
      if (
        (model.configurationId || model.accountProviderId) &&
        !catalog.items.some(
          (item) => modelBaseKey(item) === modelBaseKey(model) && item.id === model.id,
        )
      ) {
        const key = JSON.stringify([owner, modelBaseKey(model), model.id, modelSettingsRevision]);
        if (lastRefresh.current !== key) {
          lastRefresh.current = key;
          void ensureCatalog(profileId, true);
        }
      } else lastRefresh.current = undefined;
      return;
    }
    lastRefresh.current = undefined;
    if (
      !catalog.live ||
      catalog.error ||
      !catalog.items.some((item) => item.available !== false) ||
      (chat.purpose === 'history' && chat.kind === 'openclaw' && chat.nativeSessionId)
    )
      return;
    const key = JSON.stringify([
      identity,
      chat.conversationId,
      profileId,
      modelSettingsRevision,
      catalog.generation,
    ]);
    if (attempts.current.get(owner) === key) return;
    attempts.current.set(owner, key);
    void selectRuntime(chat.conversationId, { profileId, fillMissingModel: true }).then(
      (next) => {
        // Read the latest projection instead of replacing a newer manual choice with this response.
        if (next.model && attempts.current.get(owner) === key && !selectionPending.current)
          refresh();
      },
      () => {
        // Older gateways reject this field. An unconditional selection could overwrite a user choice.
      },
    );
  }, [
    identity,
    chat,
    profileId,
    hidden,
    switching,
    selectionPending,
    sending,
    catalog,
    modelSettingsRevision,
    ensureCatalog,
    selectRuntime,
    refresh,
  ]);
}
