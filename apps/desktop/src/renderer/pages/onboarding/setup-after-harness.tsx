import { FeedbackToast } from '../../ui/result-toast.js';
import { beginSetupWelcome } from './setup-transition.js';
import { LoadingLabel } from '../../ui/loading.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { SetupModelCheck } from './setup-model-card.js';
import { Icon } from '../../ui/components.js';
import { ModelSettingsPanel } from '../models/model-settings.js';
import { desktopIdentity } from '../../host/account-client.js';
import { SetupPage, SetupProgress } from './setup-frame.js';
import { useEffect, useMemo, useState } from 'react';
import type {
  AccountSessionView,
  RuntimeKind,
  RuntimeModel,
  RuntimeModelSelection,
  SaveEventProcessingSettings,
} from '@hh/contracts';
import { client } from '../../host/chat-client.js';
import {
  ConnectionsPanel,
  useChannelAuthorization,
  useConnectorCliStatus,
} from '../connections/connections.js';
import { usePluginUi } from '../plugins/plugin-ui.js';
import { DecisionSettingsPanel } from '../settings/decisions/decision-settings.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { UiSelect } from '../../ui/ui-select.js';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { notificationStatus, openNotificationPermissions } from '../../host/native-channels.js';
import { modelKey } from '../models/model-catalog.js';
import { desktopAgentName, t } from '../../i18n/locale.js';
import { useLaunchContent } from '../../app/launch-content.js';
import './setup-after-harness.css';

function NotificationAccess() {
  const [disk, setDisk] = useState('');
  const [error, setError] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    async function check() {
      const db = await notificationStatus()
        .then((s) => s.notificationDatabase)
        .catch(() => 'unknown');
      if (!active) return;
      setDisk(db);
    }
    void check();
    const focus = () => refresh((n) => n + 1);
    window.addEventListener('focus', focus);
    return () => {
      active = false;
      window.removeEventListener('focus', focus);
    };
  }, [revision]);
  const readable = disk === 'readable';
  const unavailable = disk === 'permissionOrDatabaseUnavailable';
  return (
    <section className="setup-suite">
      <h2>{t('setup.permissionTitle')}</h2>
      <div className="setup-permission">
        <span className="permission-icon">
          <Icon name="storage" />
        </span>
        <div>
          <strong>{t('setup.disk')}</strong>
          <p>{t('setup.readHint')}</p>
        </div>
        <small role="status" data-state={readable ? 'on' : unavailable ? 'off' : 'unknown'}>
          {t(
            readable
              ? 'setup.canRead'
              : unavailable
                ? 'setup.cannotRead'
                : !disk
                  ? 'settings.onboarding.checking'
                  : disk === 'unsupportedSchema'
                    ? 'settings.connections.unsupported'
                    : 'setup.unknown',
          )}
        </small>
        <button
          className="pill setup-open-settings"
          aria-label={t('setup.disk') + ' · ' + t('setup.settings')}
          onClick={() => {
            setError(false);
            void openNotificationPermissions().catch(() => setError(true));
          }}
        >
          {t('setup.settings')}
        </button>
      </div>
      {error && <FeedbackToast blocking>{t('setup.permissionError')}</FeedbackToast>}
    </section>
  );
}

function AccessStep({ session }: { session: AccountSessionView }) {
  const [cache] = useState({});
  const authorization = useChannelAuthorization();
  const connectorCli = useConnectorCliStatus(session.agent.agentId);
  const plugins = usePluginUi();
  return (
    <>
      {desktopBridge() && <NotificationAccess />}
      <section className="setup-suite setup-connections-suite">
        <ConnectionsPanel
          onboarding
          cache={cache}
          authorization={authorization}
          connectorCli={connectorCli}
          session={session}
          plugins={plugins.items}
          navigate={(page) => {
            location.hash = '#' + page;
          }}
        />
      </section>
    </>
  );
}

async function readSetupModels(preferredProfile: string, preferredKind?: RuntimeKind) {
  const [main, profiles] = await Promise.all([
    client.mainConversation(),
    client.profiles(preferredKind, true, preferredProfile || undefined),
  ]);
  const ready = profiles.filter((p) => p.availability === 'ready');
  const profileId = preferredProfile || (preferredKind ? undefined : main.runtimeProfileId);
  const profile = profileId
    ? profiles.find((p) => p.profileId === profileId)
    : preferredKind
      ? (ready[0] ?? profiles[0])
      : (ready.find((p) => p.kind === 'codex') ?? ready[0]);
  if (!profile) throw Error();
  const models = (await client.models(profile.profileId)).filter((m) => m.available !== false);
  return { main, profile, models };
}

function ModelsStep({
  readModels,
  preferredKind,
  preferredProfile,
  finish,
}: {
  preferredKind?: RuntimeKind | undefined;
  preferredProfile: string;
  readModels(revision: number): ReturnType<typeof readSetupModels>;
  finish(): void;
}) {
  const [catalog, setCatalog] = useState<{ profileId: string; models: RuntimeModel[] }>();
  const [kind, setKind] = useState('');
  const [processing, setProcessing] = useState<SaveEventProcessingSettings>();
  const [editingMain, setEditingMain] = useState(false);
  const [choice, setChoice] = useState('');
  const [revision, retry] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    async function load() {
      setError('');
      const { main, profile, models } = await readModels(revision);
      if (!active) return;
      setKind(profile.kind);
      const luna =
        profile.kind === 'codex' &&
        (models.find((m) => m.source === 'native' && /(?:^|[-/ ])luna(?:$|[-/ ])/i.test(m.id)) ??
          models.find((m) => /(?:^|[-/ ])luna(?:$|[-/ ])/i.test(m.id)));
      const previous = models.find(
        (m) => main.runtimeModel && modelKey(m) === modelKey(main.runtimeModel),
      );
      const selected = previous ?? (luna || models.find((m) => m.isDefault) || models[0]);
      setCatalog({ profileId: profile.profileId, models });
      setChoice(selected ? modelKey(selected) : '');
    }
    void load().catch(() => {
      if (active) setError(t('desktop.chat.modelListUnavailable'));
    });
    return () => {
      active = false;
    };
  }, [revision, readModels]);

  async function applySelection(profileId: string, model: RuntimeModelSelection | null) {
    if (busy) return;
    const welcome = beginSetupWelcome();
    if (!profileId) {
      finish();
      return;
    }
    const identity = desktopIdentity();
    setBusy(true);
    setError('');
    try {
      for (let attempt = 0; ; attempt++) {
        if (desktopIdentity() !== identity) throw new Error('identity_changed');
        try {
          const main = await client.mainConversation();
          if (desktopIdentity() !== identity) throw new Error('identity_changed');
          if (
            main.runtimeProfileId !== profileId ||
            (model && (!main.runtimeModel || modelKey(main.runtimeModel) !== modelKey(model)))
          ) {
            const saved = await client.selectRuntime(main.conversationId, { profileId, model });
            if (
              saved.profileId !== profileId ||
              (model && (!saved.model || modelKey(saved.model) !== modelKey(model)))
            )
              throw new Error('runtime_selection_mismatch');
          }
          break;
        } catch (cause) {
          const code = cause instanceof Error ? cause.message : String(cause);
          if (
            !desktopBridge() ||
            attempt >= 8 ||
            !['service_unavailable', 'gateway_http_503'].includes(code)
          )
            throw cause;
          await new Promise((resolve) => setTimeout(resolve, 750));
        }
      }
      if (model && processing) await client.saveEventProcessing(processing);
      finish();
    } catch {
      welcome.cancel();
      setError(t('setup.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function saveMain() {
    const model = catalog?.models.find((m) => modelKey(m) === choice);
    if (!catalog || !model) return;
    const { id, provider, configurationId, accountProviderId } = model;
    await applySelection(catalog.profileId, {
      id,
      ...(provider && { provider }),
      ...(configurationId && { configurationId }),
      ...(accountProviderId && { accountProviderId }),
    });
  }
  const chosen = catalog?.models.find((m) => modelKey(m) === choice);
  return (
    <>
      <div className="setup-followup-scroll setup-models-scroll">
        <section className="setup-suite setup-main-picker">
          <header>
            <strong>{t('setup.mainModel')}</strong>
            {(kind === 'codex' || kind === 'pi') && (
              <button
                type="button"
                className="account-link"
                aria-haspopup="dialog"
                onClick={() => setEditingMain(true)}
              >
                {t('settings.modelSettings.customModels')}
              </button>
            )}
            <SetupModelCheck ready={Boolean(chosen && !error)} />
          </header>
          <div className="setup-model-choice">
            {catalog?.models.length ? (
              <UiSelect
                label={t('setup.mainModel')}
                appearance="compact"
                value={choice}
                disabled={busy}
                onChange={setChoice}
                options={catalog.models.map((m) => ({
                  value: modelKey(m),
                  label: [
                    m.vendor ||
                      m.sourceName ||
                      m.catalogSource?.label ||
                      m.provider ||
                      (kind === 'codex' ? 'OpenAI' : ''),
                    m.name,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                }))}
              />
            ) : (
              !error &&
              (catalog ? (
                <FeedbackToast blocking>{t('desktop.chat.noModels')}</FeedbackToast>
              ) : (
                <p role="status">{t('desktop.chat.loading')}</p>
              ))
            )}
            {error ? <FeedbackToast blocking>{error}</FeedbackToast> : null}
            {(error || catalog?.models.length === 0) && (
              <button className="account-link" onClick={() => retry((n) => n + 1)}>
                {t('settings.onboarding.checkAgain')}
              </button>
            )}
          </div>
        </section>
        <OverlayPresence>
          {editingMain && (
            <SettingsFormDialog
              title={t('settings.modelSettings.customModels')}
              onClose={() => setEditingMain(false)}
            >
              {(kind === 'codex' || kind === 'pi') && (
                <div className="setup-custom-models">
                  <ModelSettingsPanel
                    protocols={kind === 'codex' ? ['responses'] : ['responses', 'chat-completions']}
                    onChanged={() => retry((n) => n + 1)}
                  />
                </div>
              )}
            </SettingsFormDialog>
          )}
        </OverlayPresence>
        <DecisionSettingsPanel onDraft={setProcessing} />
      </div>
      <footer className="setup-final-actions">
        <button
          className="account-link"
          disabled={busy}
          onClick={() =>
            void applySelection(preferredKind ? (catalog?.profileId ?? '') : preferredProfile, null)
          }
        >
          {t('setup.skip')}
        </button>
        <button
          className="pill primary"
          aria-busy={busy}
          disabled={!choice || busy}
          onClick={() => void saveMain()}
        >
          {busy ? <LoadingLabel>{t('setup.starting')}</LoadingLabel> : t('setup.saveEnter')}
        </button>
      </footer>
    </>
  );
}

export function SetupAfterHarness({
  session,
  stage,
  pendingRuntime,
  codexStatus,
  preferredKind,
  preferredProfile,
  advance,
}: {
  session: AccountSessionView;
  stage: 'access' | 'models';
  pendingRuntime?: boolean;
  codexStatus?: Promise<{ signedIn: boolean } | undefined> | undefined;
  preferredKind?: RuntimeKind | undefined;
  preferredProfile: string;
  advance(next: 'welcome' | 'agent' | 'access' | 'models' | 'guide'): void;
}) {
  useLaunchContent(true);
  const access = stage === 'access';
  const readModels = useMemo(() => {
    let cached: { revision: number; result: ReturnType<typeof readSetupModels> } | undefined;
    return (revision: number) => {
      if (cached?.revision === revision) return cached.result;
      const result = readSetupModels(preferredProfile, preferredKind);
      cached = { revision, result };
      void result.catch(() => {
        if (cached?.result === result) cached = undefined;
      });
      return result;
    };
  }, [
    preferredProfile,
    preferredKind,
    session.account.tenantId,
    session.account.accountId,
    session.agent.agentId,
  ]);
  useEffect(() => {
    if (!access || pendingRuntime || preferredKind !== 'codex' || !desktopBridge()) return;
    let current = true;
    const login = codexStatus
      ? codexStatus.then((status) => status?.signedIn)
      : client
          .codexInstallation(true)
          .then(
            (status) =>
              !!status.currentVersion &&
              status.loginStatus !== 'unknown' &&
              status.loginStatus !== 'signedOut',
          );
    void login
      .then((signedIn) => {
        if (current && signedIn) return readModels(0);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [access, pendingRuntime, preferredKind, codexStatus, readModels]);
  return (
    <SetupPage
      className="onboarding onboarding-agent-select setup-followup"
      agentName={desktopAgentName(session.agent)}
    >
      <section className="onboarding-panel setup-followup-content" key={stage}>
        <SetupProgress
          step={access ? 3 : 4}
          back={(step) => advance(step === 1 ? 'welcome' : step === 2 ? 'agent' : 'access')}
        />
        <div className="auth-title">
          <h2>{t(access ? 'setup.access' : 'setup.models')}</h2>
        </div>
        {access ? (
          <div className="setup-followup-scroll">
            {pendingRuntime ? (
              <>
                <NotificationAccess />
                <section className="setup-suite">
                  <h2>{t('settings.nav.connections')}</h2>
                  <p role="status">{t('first.loading')}</p>
                </section>
              </>
            ) : (
              <AccessStep session={session} />
            )}
          </div>
        ) : pendingRuntime ? (
          <p role="status">{t('first.loading')}</p>
        ) : (
          <ModelsStep
            readModels={readModels}
            preferredKind={preferredKind}
            preferredProfile={preferredProfile}
            finish={() => advance('guide')}
          />
        )}
        {access && (
          <footer>
            <button className="account-link" onClick={() => advance('models')}>
              {t('setup.skip')}
            </button>
            <button className="pill primary" onClick={() => advance('models')}>
              {t('settings.accountForm.next')}
            </button>
          </footer>
        )}
      </section>
    </SetupPage>
  );
}
