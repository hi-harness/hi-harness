import { Icon } from './components.js';
import { ModelSettingsPanel } from './model-settings.js';
import { desktopIdentity } from './account-client.js';
import { WelcomeStory, SetupProgress } from './setup-frame.js';
import { useEffect, useRef, useState } from 'react';
import type { AccountSessionView, RuntimeModel } from '@hh/contracts';
import { client } from './chat-client.js';
import { ConnectionsPanel, useChannelAuthorization, useConnectorCliStatus } from './connections.js';
import { usePluginUi } from './plugin-ui.js';
import { DecisionSettingsPanel } from './decision-settings.js';
import { desktopBridge } from './desktop-bridge.js';
import { notificationStatus, openNotificationPermissions } from './native-channels.js';
import { modelKey } from './model-catalog.js';
import { desktopAgentName, t } from './locale.js';
import { useLaunchContent } from './launch-content.js';
import './setup-after-harness.css';

function NotificationAccess() {
  const [disk, setDisk] = useState('');
  const [notifications, setNotifications] = useState('');
  const [error, setError] = useState(false);
  const [revision, refresh] = useState(0);
  const prompted = useRef(false);
  const opened = useRef(false);
  async function permission(method: string) {
    return desktopBridge()!.postMessage({ method, identity: desktopIdentity() });
  }
  useEffect(() => {
    let active = true;
    async function check() {
      const [db, auth] = await Promise.all([
        notificationStatus()
          .then((s) => s.notificationDatabase)
          .catch(() => 'unknown'),
        permission('notificationAuthorization')
          .then((v) => (typeof v === 'string' ? v : 'unknown'))
          .catch(() => 'unknown'),
      ]);
      if (!active) return;
      setDisk(db);
      setNotifications(auth);
      if (auth === 'notDetermined' && !prompted.current) {
        prompted.current = true;
        try {
          await permission('requestNotificationAuthorization');
        } catch {
          if (active) setError(true);
        }
        if (active) refresh((n) => n + 1);
      } else if (db === 'permissionOrDatabaseUnavailable' && !opened.current) {
        opened.current = true;
        try {
          await openNotificationPermissions();
        } catch {
          if (active) setError(true);
        }
      }
    }
    void check();
    const focus = () => refresh((n) => n + 1);
    window.addEventListener('focus', focus);
    return () => {
      active = false;
      window.removeEventListener('focus', focus);
    };
  }, [revision]);
  const allowed = notifications === 'authorized' || notifications === 'provisional';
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
        <small role="status" className={disk === 'readable' ? 'ready' : ''}>
          {t(
            !disk
              ? 'setup.checking'
              : disk === 'readable'
                ? 'setup.canRead'
                : disk === 'unsupportedSchema'
                  ? 'settings.connections.unsupported'
                  : disk === 'permissionOrDatabaseUnavailable'
                    ? 'setup.cannotRead'
                    : 'setup.unknown',
          )}
        </small>
        {disk && disk !== 'readable' && (
          <button
            className="pill"
            aria-label={t('setup.disk') + ' · ' + t('setup.settings')}
            onClick={() => void openNotificationPermissions().catch(() => setError(true))}
          >
            {t('setup.settings')}
          </button>
        )}
      </div>
      <div className="setup-permission">
        <span className="permission-icon">
          <Icon name="bell" />
        </span>
        <div>
          <strong>{t('setup.alerts')}</strong>
          <p>{t('setup.alertHint')}</p>
        </div>
        <small role="status" className={allowed ? 'ready' : ''}>
          {t(
            !notifications
              ? 'setup.checking'
              : allowed
                ? 'setup.allowed'
                : notifications === 'denied'
                  ? 'setup.denied'
                  : notifications === 'notDetermined'
                    ? 'setup.notRequested'
                    : 'setup.unknown',
          )}
        </small>
        {notifications && !allowed && (
          <button
            className="pill"
            aria-label={
              t('setup.alerts') +
              ' · ' +
              t(notifications === 'denied' ? 'setup.settings' : 'setup.request')
            }
            onClick={() =>
              void permission('requestNotificationAuthorization')
                .then(() => refresh((n) => n + 1))
                .catch(() => setError(true))
            }
          >
            {t(notifications === 'denied' ? 'setup.settings' : 'setup.request')}
          </button>
        )}
      </div>
      {error && <p role="alert">{t('setup.permissionError')}</p>}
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
      <section className="setup-suite">
        <h2>{t('settings.nav.connections')}</h2>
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

function ModelsStep({ preferredProfile, finish }: { preferredProfile: string; finish(): void }) {
  const [catalog, setCatalog] = useState<{ profileId: string; models: RuntimeModel[] }>();
  const [kind, setKind] = useState('');
  const [choice, setChoice] = useState('');
  const [revision, retry] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [decisionDirty, setDecisionDirty] = useState(false);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const decision = useRef<HTMLDivElement>(null);
  const entering = useRef(false);
  useEffect(() => {
    let active = true;
    async function load() {
      setError('');
      const [main, profiles] = await Promise.all([
        client.mainConversation(),
        client.profiles(undefined, true, preferredProfile || undefined),
      ]);
      const ready = profiles.filter((p) => p.availability === 'ready');
      const profileId = preferredProfile || main.runtimeProfileId;
      const profile = profileId
        ? profiles.find((p) => p.profileId === profileId)
        : (ready.find((p) => p.kind === 'codex') ?? ready[0]);
      if (!profile) throw Error();
      if (!active) return;
      setKind(profile.kind);
      const models = (await client.models(profile.profileId)).filter((m) => m.available !== false);
      if (!active) return;
      const luna =
        profile.kind === 'codex' &&
        (models.find((m) => m.source === 'native' && /(?:^|[-/ ])luna(?:$|[-/ ])/i.test(m.id)) ??
          models.find((m) => /(?:^|[-/ ])luna(?:$|[-/ ])/i.test(m.id)));
      const fallback =
        models.find((m) => main.runtimeModel && modelKey(m) === modelKey(main.runtimeModel)) ??
        models.find((m) => m.isDefault) ??
        models[0];
      const selected = luna || fallback;
      setCatalog({ profileId: profile.profileId, models });
      setChoice(selected ? modelKey(selected) : '');
    }
    void load().catch(() => {
      if (active) setError(t('desktop.chat.modelListUnavailable'));
    });
    return () => {
      active = false;
    };
  }, [revision, preferredProfile]);

  async function skipModels() {
    if (!preferredProfile) {
      finish();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const main = await client.mainConversation();
      if (main.runtimeProfileId !== preferredProfile) {
        const saved = await client.selectRuntime(main.conversationId, {
          profileId: preferredProfile,
          model: null,
        });
        if (saved.profileId !== preferredProfile) throw new Error('runtime_profile_mismatch');
      }
      finish();
    } catch {
      setError(t('setup.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function saveMain() {
    const model = catalog?.models.find((m) => modelKey(m) === choice);
    if (!catalog || !model) return;
    setBusy(true);
    setError('');
    try {
      const current = await client.mainConversation();
      const { id, provider, configurationId, accountProviderId } = model;
      const saved = await client.selectRuntime(current.conversationId, {
        profileId: catalog.profileId,
        model: {
          id,
          ...(provider && { provider }),
          ...(configurationId && { configurationId }),
          ...(accountProviderId && { accountProviderId }),
        },
      });
      if (saved.profileId !== catalog.profileId || !saved.model || modelKey(saved.model) !== choice)
        throw Error();
      finish();
    } catch {
      setError(t('setup.saveFailed'));
    } finally {
      setBusy(false);
    }
  }
  function enter() {
    if (!decisionDirty) {
      void saveMain();
      return;
    }
    const form = decision.current?.querySelector('form');
    if (!form || !form.reportValidity()) return;
    entering.current = true;
    form.requestSubmit();
  }
  return (
    <>
      <div className="setup-followup-scroll">
        <section className="setup-suite">
          <h2>{t('setup.mainModel')}</h2>
          {catalog?.models.length ? (
            <label>
              {t('setup.modelFor', { profile: catalog.profileId })}
              <select value={choice} disabled={busy} onChange={(e) => setChoice(e.target.value)}>
                {catalog.models.map((m) => (
                  <option key={modelKey(m)} value={modelKey(m)}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p role="status">
              {error || t(catalog ? 'desktop.chat.noModels' : 'desktop.chat.loading')}
            </p>
          )}
          {error && catalog?.models.length ? <p role="alert">{error}</p> : null}
          {(error || catalog?.models.length === 0) && (
            <button className="account-link" onClick={() => retry((n) => n + 1)}>
              {t('settings.onboarding.checkAgain')}
            </button>
          )}
          {(kind === 'codex' || kind === 'pi') && (
            <details className="setup-provider">
              <summary>{t('settings.modelSettings.customModels')}</summary>
              <ModelSettingsPanel
                actionsOnly
                protocols={kind === 'codex' ? ['responses'] : ['responses', 'chat-completions']}
                onChanged={() => retry((n) => n + 1)}
              />
            </details>
          )}
        </section>
        <div ref={decision} className="setup-suite">
          <DecisionSettingsPanel
            onboarding
            onChange={() => setDecisionDirty(true)}
            onBusy={setDecisionBusy}
            onSaved={() => {
              setDecisionDirty(false);
              if (entering.current) {
                entering.current = false;
                void saveMain();
              }
            }}
            onSaveFailed={() => {
              entering.current = false;
            }}
          />
        </div>
      </div>
      <footer className="setup-final-actions">
        <button
          className="account-link"
          disabled={busy || decisionBusy}
          onClick={() => void skipModels()}
        >
          {t('setup.skip')}
        </button>
        <button className="pill primary" disabled={!choice || busy || decisionBusy} onClick={enter}>
          {t('setup.saveEnter')}
        </button>
      </footer>
    </>
  );
}

export function SetupAfterHarness({
  session,
  stage,
  preferredProfile,
  advance,
}: {
  session: AccountSessionView;
  stage: 'access' | 'models';
  preferredProfile: string;
  advance(next: 'agent' | 'access' | 'models' | 'guide'): void;
}) {
  useLaunchContent(true);
  const access = stage === 'access';
  return (
    <main className="onboarding onboarding-agent-select setup-followup">
      <WelcomeStory agentName={desktopAgentName(session.agent)} />
      <section className="onboarding-panel setup-followup-content" key={stage}>
        <SetupProgress
          step={access ? 3 : 4}
          back={(step) => advance(step === 2 ? 'agent' : 'access')}
        />
        <div className="auth-title">
          <h2>{t(access ? 'setup.access' : 'setup.models')}</h2>
        </div>
        {access ? (
          <div className="setup-followup-scroll">
            <AccessStep session={session} />
          </div>
        ) : (
          <ModelsStep preferredProfile={preferredProfile} finish={() => advance('guide')} />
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
    </main>
  );
}
