import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { CHAT_ATTACHMENT_MAX_PER_MESSAGE } from '@hi-harness/contracts/chat-attachment';
import type { createChatClient } from '@hi-harness/client-sdk';
import type {
  ChatProfile,
  ChatSnapshot,
  RuntimeModel,
  RuntimeModelSelection,
  SidechatWorkspace,
} from '@hi-harness/contracts';
import { ModelPicker, type ExecutionSelectionPatch } from '../models/model-picker.js';
import { resolveEffectiveEffort } from '../models/model-catalog.js';
import { useModelFavorites } from '../models/model-favorites.js';
import { selectRuntimeModel } from '@hi-harness/contracts/model';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import {
  ANTIGRAVITY_SETUP_ID,
  canCheckSidechatModels,
  UNCONNECTED_OPENCODE_PROFILE_ID,
  useRuntimeCatalogs,
} from '../models/use-runtime-catalogs.js';
import { Icon } from '../../ui/components.js';
import { projectMonogram, projectTone } from './project-picker.js';
import { t } from '../../i18n/locale.js';
import type { NavigationIntentGuard } from './conversation-search.js';
import { AttachmentDrafts } from './attachment-drafts.js';
import {
  attachmentMarkdown,
  chooseChatFiles,
  savePastedFiles,
  type Attachment,
} from './attachments.js';
import './attachments.css';
import './new-sidechat-page.css';

type Client = ReturnType<typeof createChatClient>;

function supportsSelection(model: RuntimeModel, selection: RuntimeModelSelection) {
  const effort = selection.reasoningEffort;
  return (
    model.available !== false &&
    model.id === selection.id &&
    model.provider === selection.provider &&
    model.configurationId === selection.configurationId &&
    model.accountProviderId === selection.accountProviderId &&
    (!effort ||
      model.reasoningEfforts?.includes(effort) ||
      (effort === 'default' &&
        !model.reasoningEfforts?.length &&
        model.defaultReasoningEffort === 'default'))
  );
}

export function NewSidechatPage({
  client,
  navigationGuard,
  scopeKey,
  agentName,
  projectId,
  projectName,
  sources,
  harnessRevision,
  modelSettingsRevision,
  onCreated,
  onClearProject,
  onOpenSettings,
}: {
  client: Client;
  navigationGuard: NavigationIntentGuard;
  scopeKey: string;
  agentName: string;
  projectId?: string | null | undefined;
  projectName?: string | undefined;
  sources: SidechatWorkspace['sources'];
  harnessRevision: number;
  modelSettingsRevision: number;
  onCreated(snapshot: ChatSnapshot): void;
  onClearProject(): void;
  onOpenSettings(page: 'runtime' | 'models'): void;
}) {
  const [choice, setChoice] = useState<{
    profile: ChatProfile;
    model: RuntimeModelSelection | undefined;
    display?: RuntimeModel | undefined;
  }>();
  const [revision, refresh] = useState(0);
  const locked = useRef(false);
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const pendingSubmission = useRef<
    | {
        profileId: string;
        model: string;
        text: string;
        clientConversationId: string;
        clientMessageId: string;
      }
    | undefined
  >(undefined);

  const favorites = useModelFavorites(scopeKey);
  const directory = useRuntimeCatalogs(
    client,
    scopeKey,
    harnessRevision,
    modelSettingsRevision,
    revision,
    true,
  );
  const { profiles, catalogs, ensureCatalog, getSnapshot } = directory;
  useEffect(() => {
    void directory.loadSelectableProfiles();
  }, [directory.loadSelectableProfiles]);

  const selectableProfiles = useMemo(() => {
    const entries: ChatProfile[] =
      profiles ??
      sources.map(({ profileId, kind }) => ({
        profileId,
        kind,
        hostId: '',
        availability: 'ready',
      }));
    if (choice && !entries.some((p) => p.profileId === choice.profile.profileId))
      return [
        ...entries.filter(
          (p) => choice.profile.kind !== 'antigravity' || p.profileId !== ANTIGRAVITY_SETUP_ID,
        ),
        { ...choice.profile, availability: 'unavailable' as const },
      ];
    return entries;
  }, [profiles, sources, choice]);

  const candidates = useMemo(
    () =>
      (profiles ?? [])
        .filter((p) => canCheckSidechatModels(p) && p.profileId !== UNCONNECTED_OPENCODE_PROFILE_ID)
        .sort((a, b) => {
          const rank = (p: ChatProfile) => (p.kind === 'antigravity' ? 2 : p.kind === 'pi' ? 1 : 0);
          return (
            rank(a) - rank(b) ||
            a.kind.localeCompare(b.kind) ||
            a.profileId.localeCompare(b.profileId)
          );
        }),
    [profiles],
  );
  const available = (id: string) => {
    const catalog = catalogs.get(id);
    if (!catalog || catalog.loading || catalog.error || catalog.loginRequired || catalog.unverified)
      return undefined;
    return catalog.items.find((m) => m.available !== false);
  };
  // Stop at the first unresolved candidate even if a later prefetch finished first.
  const preferred = candidates.find(
    (p) =>
      !catalogs.has(p.profileId) ||
      catalogs.get(p.profileId)?.loading ||
      catalogs.get(p.profileId)?.nativeDefault ||
      available(p.profileId),
  );
  const activeProfile = choice?.profile ?? preferred ?? candidates[0] ?? selectableProfiles[0];
  const activeProfileId = activeProfile?.profileId ?? '';
  const activeKind = activeProfile?.kind ?? '';
  const activeCatalog = catalogs.get(activeProfileId);
  const fallback = available(activeProfileId);
  const effectiveModel = choice
    ? choice.model
    : fallback
      ? selectRuntimeModel({
          ...fallback,
          reasoningEffort: resolveEffectiveEffort(fallback, fallback),
        })
      : undefined;

  useEffect(() => {
    if (choice) {
      if (candidates.some((p) => p.profileId === choice.profile.profileId))
        void ensureCatalog(choice.profile.profileId);
    } else if (preferred) void ensureCatalog(preferred.profileId);
    for (const profile of candidates)
      if (profile.kind === 'antigravity') void ensureCatalog(profile.profileId);
  }, [choice, candidates, preferred, ensureCatalog]);

  function status(id: string) {
    if (directory.directoryError) return 'failed';
    if (!profiles || directory.directoryLoading) return 'checking';
    const profile = profiles.find((p) => p.profileId === id);
    if (!profile || !canCheckSidechatModels(profile)) return 'unverified';
    const catalog = catalogs.get(id);
    if (!catalog || catalog.loading) return 'checking';
    if (catalog.loginRequired) return 'signIn';
    if (catalog.unverified) return 'unverified';
    if (catalog.error) return 'failed';
    if (!catalog.nativeDefault && !available(id)) return 'empty';
    return undefined;
  }
  const selectionMissing =
    choice &&
    (effectiveModel
      ? !activeCatalog?.items.some((m) => supportsSelection(m, effectiveModel))
      : !activeCatalog?.nativeDefault);
  const reason =
    !choice && profiles && !candidates.length && !directory.directoryError
      ? 'setup'
      : (status(activeProfileId) ?? (selectionMissing ? 'missing' : undefined));
  const blocked = !!reason || (!effectiveModel && !activeCatalog?.nativeDefault);
  const hiddenAntigravity = selectableProfiles.filter(
    (p) => p.kind === 'antigravity' && status(p.profileId),
  );
  const pickerProfiles = selectableProfiles.filter((p) => !hiddenAntigravity.includes(p));
  const canRecheck = hiddenAntigravity.some((p) => status(p.profileId) !== 'checking');

  function recheckAntigravity() {
    if (directory.directoryError || hiddenAntigravity.some((p) => !canCheckSidechatModels(p)))
      refresh((n) => n + 1);
    else for (const p of hiddenAntigravity) void ensureCatalog(p.profileId, true);
  }
  function notice(
    state: ReturnType<typeof status> | 'missing' | 'setup',
    id: string,
    settings: () => void,
  ) {
    if (!state)
      return catalogs.get(id)?.nativeDefault ? (
        <div className="model-picker-row" data-selected={activeProfileId === id && !effectiveModel}>
          <button
            type="button"
            className="model-picker-choice"
            disabled={submitting}
            onClick={() => handleSelectExecution({ profileId: id })}
          >
            {t('desktop.newSidechat.gatewayDefault')}
          </button>
        </div>
      ) : null;
    return (
      <UiEmptyState size="sm" title={t(`desktop.newSidechat.${state}`)}>
        {state !== 'checking' && (
          <>
            <button
              type="button"
              className="ui-empty-action"
              disabled={submitting}
              onClick={() => {
                if (directory.directoryError || state === 'setup' || state === 'unverified')
                  refresh((n) => n + 1);
                else void ensureCatalog(id, true);
              }}
            >
              {state === 'failed' ? t('desktop.modelPicker.retry') : t('desktop.newSidechat.check')}
            </button>
            <button
              type="button"
              className="ui-empty-action"
              disabled={submitting}
              onClick={settings}
            >
              {state === 'signIn'
                ? t('desktop.newSidechat.loginSettings')
                : t('desktop.modelPicker.runtimeSettings')}
            </button>
          </>
        )}
      </UiEmptyState>
    );
  }

  function handleSelectExecution(patch: ExecutionSelectionPatch) {
    const profile = profiles?.find((p) => p.profileId === patch.profileId);
    if (locked.current || !profile || status(profile.profileId)) return;
    if (!patch.model) {
      if (catalogs.get(profile.profileId)?.nativeDefault) {
        setError('');
        setChoice({ profile, model: undefined });
      }
      return;
    }
    const model = patch.model;
    const display = catalogs
      .get(profile.profileId)
      ?.items.find((item) => supportsSelection(item, model));
    if (!display) return;
    setError('');
    setChoice({ profile, model, display });
  }

  // Other runtimes can connect while this draft is being created.
  const selectedProfile = profiles?.find((p) => p.profileId === activeProfileId);
  const current = useRef(getSnapshot);
  useLayoutEffect(() => {
    current.current = getSnapshot;
    return () => {
      current.current = () => ({ catalogs: new Map() });
    };
  }, [getSnapshot]);
  function stillValid(expected = activeCatalog) {
    const latest = current.current();
    return (
      current.current === getSnapshot &&
      !!selectedProfile &&
      latest.profiles?.find((p) => p.profileId === activeProfileId) === selectedProfile &&
      latest.catalogs.get(activeProfileId) === expected &&
      !latest.directoryLoading &&
      !latest.directoryError
    );
  }

  async function attach(files?: File[], clipboard = false) {
    if (submitting || attachmentBusy) return;
    setAttachmentBusy(true);
    setError('');
    try {
      const saved = await (files ? savePastedFiles(files, clipboard) : chooseChatFiles());
      if (saved.length) {
        const next = new Map([...attachments, ...saved].map((file) => [file.path, file]));
        if (next.size > CHAT_ATTACHMENT_MAX_PER_MESSAGE) {
          setError(t('desktop.attachments.limit'));
          return;
        }
        setAttachments([...next.values()]);
      }
    } catch {
      setError(t('desktop.chat.attachmentUnavailable'));
    } finally {
      setAttachmentBusy(false);
    }
  }

  async function submit() {
    if (blocked || locked.current || !stillValid()) return;
    const trimmed = text.trim();
    if ((!trimmed && !attachments.length) || submitting || attachmentBusy) return;
    const input = [trimmed, ...attachments.map(attachmentMarkdown)].filter(Boolean).join('\n\n');
    if (!activeProfile) return;
    locked.current = true;
    if (!choice) setChoice({ profile: activeProfile, model: effectiveModel, display: fallback });
    setSubmitting(true);
    setError('');

    // Reuse clientConversationId & clientMessageId across unconfirmed retries
    // so server-side deduplication recovers the original draft instead of creating a duplicate run.
    const model = JSON.stringify(effectiveModel ? selectRuntimeModel(effectiveModel) : null);
    const existing = pendingSubmission.current;
    const submission =
      existing &&
      existing.profileId === activeProfileId &&
      existing.model === model &&
      existing.text === input
        ? existing
        : (pendingSubmission.current = {
            profileId: activeProfileId,
            model,
            text: input,
            clientConversationId: crypto.randomUUID(),
            clientMessageId: crypto.randomUUID(),
          });
    const { clientConversationId, clientMessageId } = submission;
    const intent = navigationGuard.advance();
    try {
      let confirmed = activeCatalog;
      if (activeKind === 'antigravity') {
        await ensureCatalog(activeProfileId, true);
        confirmed = getSnapshot().catalogs.get(activeProfileId);
        if (
          !effectiveModel ||
          !stillValid(confirmed) ||
          confirmed?.unverified ||
          confirmed?.loginRequired ||
          !confirmed?.items.some((m) => supportsSelection(m, effectiveModel))
        )
          return;
      }
      const draft = await client.createHistoryDraft(activeProfileId, clientConversationId);
      if (!stillValid(confirmed)) return;
      if (effectiveModel) {
        await client.selectRuntime(draft.conversationId, {
          profileId: activeProfileId,
          model: effectiveModel,
        });
        if (!stillValid(confirmed)) return;
      }
      if (projectId && !projectId.startsWith('repo:')) {
        void Promise.allSettled([
          client.manageSidechats({
            action: 'move',
            conversationId: draft.conversationId,
            folderId: projectId,
          }),
        ]);
      }
      await client.send(draft.conversationId, input, clientMessageId, { response: 'receipt' });
      pendingSubmission.current = undefined;
      window.dispatchEvent(new Event('hh-sidechats-changed'));
      const snapshot: ChatSnapshot = {
        ...draft,
        title:
          draft.title ||
          Array.from(trimmed.replace(/\s+/g, ' ') || attachments[0]?.name || '')
            .slice(0, 40)
            .join(''),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        messages: draft.messages?.some((message) => message.clientMessageId === clientMessageId)
          ? draft.messages
          : [
              ...(draft.messages ?? []),
              {
                id: clientMessageId,
                clientMessageId,
                role: 'user',
                text: input,
                createdAt: new Date().toISOString(),
              },
            ],
      };
      // The send succeeded even if another destination now owns the window.
      if (navigationGuard.isCurrent(intent)) onCreated(snapshot);
      else {
        setText('');
        setAttachments([]);
      }
    } catch {
      setError(t('desktop.sidechats.createUnconfirmed'));
    } finally {
      locked.current = false;
      setSubmitting(false);
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void submit();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <section
      className="chat-view sidechat new-sidechat-page"
      aria-label={t('desktop.sidechats.newChat')}
    >
      <div className="chat-header-controls">
        <div className="sidechat-current-heading">
          {projectName ? (
            <>
              <span className="sidechat-breadcrumb-project">
                <span
                  className={`project-monogram tone-${projectTone(projectName)}`}
                  aria-hidden="true"
                >
                  {projectMonogram(projectName)}
                </span>
                <span>{projectName}</span>
              </span>
              <span className="sidechat-breadcrumb-sep" aria-hidden="true">
                /
              </span>
            </>
          ) : null}
          <span className="sidechat-breadcrumb-title">{t('desktop.sidechats.newChat')}</span>
        </div>
      </div>

      <div className="new-sidechat-center">
        <div className="new-sidechat-stack">
          <div className="new-sidechat-hero">
            <h1>
              {projectName
                ? t('desktop.newSidechat.heroInProject', { projectName, agentName })
                : t('desktop.newSidechat.hero', { agentName })}
            </h1>
            {projectName && (
              <button type="button" className="new-sidechat-sublink" onClick={onClearProject}>
                {t('desktop.newSidechat.withoutProject')}
              </button>
            )}
          </div>

          <form
            className="composer"
            onSubmit={handleSubmit}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes('Files')) event.preventDefault();
            }}
            onDrop={(event) => {
              if (event.dataTransfer.files.length) {
                event.preventDefault();
                void attach(Array.from(event.dataTransfer.files));
              }
            }}
          >
            <AttachmentDrafts
              attachments={attachments}
              attachmentBusy={attachmentBusy}
              disabled={submitting || attachmentBusy}
              onRemove={(path) => {
                setAttachments((items) => items.filter((item) => item.path !== path));
              }}
            />
            <div className="composer-input-row">
              <textarea
                rows={2}
                autoFocus
                disabled={submitting}
                value={text}
                placeholder={t('desktop.newSidechat.placeholder', { agentName })}
                onChange={(event) => {
                  setText(event.target.value);
                }}
                onPaste={(event) => {
                  if (event.clipboardData.files.length) {
                    event.preventDefault();
                    void attach(Array.from(event.clipboardData.files), true);
                  }
                }}
                onKeyDown={handleKeyDown}
              />
            </div>
            <div className="composer-settings" aria-busy={submitting}>
              <button
                type="button"
                className="icon-button composer-add"
                aria-label={t('desktop.sessionReferences.upload')}
                disabled={submitting || attachmentBusy || !activeProfileId}
                onClick={() => void attach()}
              >
                <Icon name="plus" />
              </button>
              <div className="composer-primary-actions">
                {activeKind === 'antigravity' && !blocked && (
                  <button
                    type="button"
                    className="icon-button"
                    disabled={submitting}
                    aria-label={t('desktop.newSidechat.check')}
                    data-ui-tooltip={t('desktop.newSidechat.check')}
                    onClick={() => void ensureCatalog(activeProfileId, true)}
                  >
                    <Icon name="refresh" />
                  </button>
                )}
                <div
                  className="composer-execution"
                  role="group"
                  aria-label={t('desktop.chat.model')}
                >
                  <div className="composer-model">
                    <ModelPicker
                      profileId={activeProfileId}
                      kind={!choice && activeKind === 'antigravity' && blocked ? '' : activeKind}
                      profiles={pickerProfiles}
                      footerAction={() =>
                        canRecheck && (
                          <button type="button" disabled={submitting} onClick={recheckAntigravity}>
                            <Icon name="refresh" />
                            {t('desktop.newSidechat.checkAntigravity')}
                          </button>
                        )
                      }
                      catalogs={directory.catalogs}
                      catalogNotice={(id, settings) => notice(status(id), id, settings)}
                      directoryLoading={directory.directoryLoading}
                      directoryError={directory.directoryError}
                      loadProfiles={directory.loadSelectableProfiles}
                      loadCatalog={directory.ensureCatalog}
                      favorites={favorites}
                      scope="main"
                      label={t('desktop.chat.selectAgentModel')}
                      placeholder={
                        activeCatalog?.nativeDefault
                          ? t('desktop.newSidechat.gatewayDefault')
                          : t('desktop.chat.model')
                      }
                      selected={effectiveModel}
                      selectedDisplay={blocked ? choice?.display : undefined}
                      disabled={submitting}
                      busy={submitting}
                      onSelectExecution={handleSelectExecution}
                      onSettings={onOpenSettings}
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  className="send icon-button"
                  aria-label={t('desktop.chat.send')}
                  data-ui-tooltip={t('desktop.chat.sendEnter')}
                  disabled={
                    (!text.trim() && !attachments.length) ||
                    attachmentBusy ||
                    submitting ||
                    blocked ||
                    !activeProfileId
                  }
                >
                  <Icon name="arrow" />
                </button>
              </div>
            </div>
          </form>

          {reason && (
            <div role="status" className="new-sidechat-notice">
              {notice(reason, activeProfileId, () => onOpenSettings('runtime'))}
            </div>
          )}
          {error && (
            <p role="alert" className="new-sidechat-error">
              {error}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
