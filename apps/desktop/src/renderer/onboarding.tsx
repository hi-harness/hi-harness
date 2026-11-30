import { hasSetup } from './desktop-presentation.js';
import { desktopBridge } from './desktop-bridge.js';
import { desktopAgentName, t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  runtimeKinds,
  type AccountSessionView,
  type ChatProfile,
  type RuntimeKind,
} from '@hh/contracts';
import { desktopIdentity } from './account-client.js';
import { client } from './chat-client.js';
import { harnessLabels, runtimeIcons, type CodexCliProgress } from './harness-settings.js';
import { PetAvatar as Avatar } from './pet-avatar.js';
import { Icon } from './components.js';
import { useLaunchContent } from './launch-content.js';
import { onboardingKey, readOnboarding } from './onboarding-state.js';
import './onboarding.css';
import { FirstLogin, FirstConnectors } from './desktop-presentation.js';

export function OnboardingGate({
  session,
  children,
}: {
  session: AccountSessionView;
  children: ReactNode;
}) {
  const key = onboardingKey(session);
  const [stage, setStage] = useState(() => readOnboarding(localStorage, key));
  const [reviewLogin, setReviewLogin] = useState(false);
  if (hasSetup(session.account.providerId) && (stage === 'agent' || stage === 'connectors')) {
    const name = desktopAgentName(session.agent);
    if (reviewLogin)
      return (
        <FirstLogin name={name}>
          <button className="hh-first-start" onClick={() => setReviewLogin(false)}>
            {t('first.continue')}
          </button>
        </FirstLogin>
      );
    return (
      <FirstConnectors
        name={name}
        back={() => setReviewLogin(true)}
        enter={() => {
          localStorage.setItem(key, 'opening');
          location.hash = '#chat';
          setStage('opening');
        }}
      />
    );
  }
  if (stage !== 'agent') return children;
  return (
    <AgentSelection
      agentName={desktopAgentName(session.agent)}
      onEnter={(settings = false) => {
        localStorage.setItem(key, 'guide');
        if (settings) location.hash = '#runtime';
        setStage('guide');
      }}
    />
  );
}

function AgentSelection({
  agentName,
  onEnter,
}: {
  agentName: string;
  onEnter(settings?: boolean): void;
}) {
  useLaunchContent(true);
  const bridge = desktopBridge();
  const [profiles, setProfiles] = useState<ChatProfile[]>([]);
  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  const [codexReady, setCodexReady] = useState<boolean>();
  const [codexProgress, setCodexProgress] = useState<CodexCliProgress | null>(null);
  useEffect(() => {
    const update = (event: Event) =>
      setCodexProgress((event as CustomEvent<CodexCliProgress | null>).detail);
    window.addEventListener('hh-codex-cli-progress', update);
    return () => window.removeEventListener('hh-codex-cli-progress', update);
  }, []);
  const [unverified, setUnverified] = useState<RuntimeKind[]>([]);
  const [selected, setSelected] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState('');
  const actionPending = useRef(false);
  const [error, setError] = useState('');
  const ready = profiles.filter(
    (item) => item.availability === 'ready' && (item.kind !== 'codex' || codexReady !== false),
  );
  useEffect(() => {
    let active = true;
    const identity = desktopIdentity();
    setLoading(true);
    async function load() {
      try {
        const [catalog, detection, health] = await Promise.allSettled([
          client.profiles(),
          bridge
            ? (bridge.postMessage({ method: 'detectHarnesses', identity }) as Promise<
                Record<string, boolean>
              >)
            : {},
          bridge
            ? (bridge.postMessage({ method: 'checkCodexReady', identity }) as Promise<
                boolean | null
              >)
            : null,
        ]);
        if (!active || desktopIdentity() !== identity) return;
        if (catalog.status === 'rejected') throw catalog.reason;
        const items = catalog.value;
        const healthy = health.status === 'fulfilled' ? health.value : false;
        setProfiles(items);
        setInstalled(detection.status === 'fulfilled' ? detection.value : {});
        setCodexReady(healthy ?? undefined);
        setUnverified([
          ...(detection.status === 'rejected' ? (['openclaw', 'opencode'] as const) : []),
          ...(health.status === 'rejected' ? (['codex'] as const) : []),
        ]);
        const available = items.filter(
          (item) => item.availability === 'ready' && (item.kind !== 'codex' || healthy !== false),
        );
        setSelected((previous) =>
          available.some((item) => item.profileId === previous)
            ? previous
            : (available[0]?.profileId ?? ''),
        );
        setError('');
      } catch {
        if (active) {
          setProfiles([]);
          setError(t('settings.onboarding.couldNotVerifyAgentStatus'));
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [revision, bridge]);
  useEffect(() => {
    const refresh = () => {
      if (!actionPending.current) setRevision((value) => value + 1);
    };
    window.addEventListener('focus', refresh);
    window.addEventListener('hh-codex-cli-applied', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('hh-codex-cli-applied', refresh);
    };
  }, []);

  async function connect(kind: RuntimeKind) {
    if (!bridge || actionPending.current) return;
    actionPending.current = true;
    setBusy(kind);
    setError('');
    try {
      await bridge.postMessage({ method: 'connectHarness', kind, identity: desktopIdentity() });
      setRevision((value) => value + 1);
    } catch {
      setError(t('settings.onboarding.setupIsUnconfirmedCheckThe'));
    } finally {
      actionPending.current = false;
      setBusy('');
    }
  }
  async function configureCodex() {
    if (!bridge || actionPending.current) return;
    try {
      await bridge.postMessage({ method: 'openModelSettings', identity: desktopIdentity() });
    } catch {
      setError(t('settings.onboarding.couldNotOpenConfigurationEnter'));
    }
  }
  async function enter() {
    if (actionPending.current || !ready.some((item) => item.profileId === selected)) return;
    actionPending.current = true;
    setBusy('enter');
    setError('');
    try {
      const current = await client.main(selected);
      const saved =
        current.profileId === selected
          ? current
          : await client.selectRuntime(current.conversationId, { profileId: selected });
      if (saved.profileId !== selected) throw new Error('runtime_profile_mismatch');
      onEnter();
    } catch {
      setError(t('settings.onboarding.theMainChatAgentSelection'));
    } finally {
      actionPending.current = false;
      setBusy('');
    }
  }
  return (
    <main className="onboarding">
      <aside className="welcome-story">
        <div className="welcome-wordmark">
          hh<span>{t('settings.onboarding.yourPersonalAssistant')}</span>
        </div>
        <div className="welcome-companion">
          <div className="welcome-orbit">
            <Avatar />
          </div>
          <span className="welcome-name">{agentName}</span>
        </div>
        <h1>
          {t('settings.onboarding.niceToMeetYou')}
          <br />
          {t('settings.onboarding.letSGetStarted')}
        </h1>
        <p>
          {t('settings.onboarding.talkThroughWhatSHappening')}
          <br />
          {t('settings.onboarding.workWithYourAgentTo')}
        </p>
        <div className="welcome-footnote">
          <span /> hi harness
        </div>
      </aside>
      <section className="onboarding-panel" aria-label={t('settings.onboarding.selectAnAgent')}>
        <div className="onboarding-steps">
          <span className="done">{t('settings.onboarding.01GetToKnowEach')}</span>
          <i />
          <span className="current">{t('settings.onboarding.02ChooseARuntime')}</span>
        </div>
        <div className="setup-form harness-pick">
          <div className="auth-title">
            <h2>
              {agentName}
              {t('settings.onboarding.chooseYourMainChatAgent')}
            </h2>
            <p role="status">
              {loading
                ? t('settings.onboarding.checkingAvailableAgents')
                : ready.length
                  ? t('settings.onboarding.foundReadyAgentsChooseOne', { length: ready.length })
                  : t('settings.onboarding.noAgentIsReadyYet')}
            </p>
          </div>
          {codexProgress?.phase === 'downloading' && (
            <div className="codex-update-progress" role="status">
              <p>{t('settings.harnessSettings.downloadingCodexCli')}</p>
              <progress
                aria-label={t('settings.harnessSettings.codexCliDownloadProgress')}
                value={codexProgress.receivedBytes}
                max={codexProgress.totalBytes}
              />
              <span>
                {Math.floor((codexProgress.receivedBytes / codexProgress.totalBytes) * 100)}%{' '}
                {(codexProgress.receivedBytes / 1_000_000).toFixed(1)} /{' '}
                {(codexProgress.totalBytes / 1_000_000).toFixed(1)} MB
              </span>
            </div>
          )}

          <div
            className="harness-pick-list"
            role="radiogroup"
            aria-label={t('settings.onboarding.mainChatAgent')}
          >
            {runtimeKinds.map((kind) => {
              const entries = ready.filter((item) => item.kind === kind);
              if (entries.length)
                return entries.map((item) => (
                  <button
                    key={item.profileId}
                    type="button"
                    role="radio"
                    aria-checked={selected === item.profileId}
                    disabled={!!busy || loading}
                    className="harness-pick-row"
                    onClick={() => setSelected(item.profileId)}
                  >
                    <img src={runtimeIcons[kind]} alt="" />
                    <strong>
                      {harnessLabels[kind]}
                      {entries.length > 1 && <small>{item.profileId}</small>}
                    </strong>
                    <small className="ready">{t('settings.onboarding.ready')}</small>
                    <span className="harness-pick-radio" aria-hidden="true" />
                  </button>
                ));
              const managed = kind === 'openclaw' || kind === 'opencode';
              return (
                <div key={kind} className="harness-pick-row off">
                  <img src={runtimeIcons[kind]} alt="" />
                  <strong>{harnessLabels[kind]}</strong>
                  <small>
                    {loading
                      ? t('settings.onboarding.checking')
                      : error || unverified.includes(kind)
                        ? t('settings.onboarding.unverified')
                        : profiles.some((item) => item.kind === kind)
                          ? t('settings.onboarding.needsConfiguration')
                          : managed && !installed[kind]
                            ? t('settings.onboarding.notInstalled')
                            : t('settings.onboarding.disconnected')}
                  </small>
                  {kind === 'codex' && bridge ? (
                    <button
                      className="pill"
                      disabled={!!busy || loading}
                      onClick={() => void configureCodex()}
                    >
                      {t('settings.onboarding.configure')}
                    </button>
                  ) : managed && installed[kind] && bridge ? (
                    <button
                      className="pill"
                      disabled={!!busy || loading}
                      onClick={() => void connect(kind)}
                    >
                      {busy === kind ? (
                        <LoadingLabel>{t('settings.onboarding.connecting')}</LoadingLabel>
                      ) : (
                        t('settings.onboarding.connect')
                      )}
                    </button>
                  ) : (
                    <button
                      className="account-link"
                      disabled={!!busy}
                      onClick={() => onEnter(true)}
                    >
                      {t('settings.onboarding.setUpLater')}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          <p className="harness-pick-note">
            {t('settings.onboarding.otherConnectedAgentsStayAvailable')}
          </p>
          {unverified.length > 0 && (
            <p className="run-muted" role="status">
              {t('settings.onboarding.someLocalAgentsCouldNot')}
            </p>
          )}
          {error && (
            <p className="runtime-error" role="alert">
              {error}
            </p>
          )}
          <button
            className="pill primary auth-submit"
            disabled={!!busy || loading || !selected || !!error}
            onClick={() => void enter()}
          >
            {busy === 'enter' ? (
              <LoadingLabel>{t('settings.onboarding.savingSelection')}</LoadingLabel>
            ) : (
              t('settings.onboarding.openHh')
            )}
          </button>
          <div className="setup-help-actions">
            <button
              className="account-link"
              disabled={!!busy || loading}
              onClick={() => setRevision((value) => value + 1)}
            >
              {t('settings.onboarding.checkAgain')}
            </button>
            {(!ready.length || error) && (
              <button
                className="account-link"
                disabled={!!busy || loading}
                onClick={() => onEnter()}
              >
                {t('settings.onboarding.openHhAndSetUp')}
              </button>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}

export function OnboardingCard({
  session,
  active,
  hasGoal,
  onNavigate,
  onCompose,
  onGoal,
  onDismiss,
}: {
  session: AccountSessionView;
  active: boolean;
  hasGoal: boolean;
  onNavigate(page: string): void;
  onCompose(text: string): void;
  onGoal(): void;
  onDismiss(): void;
}) {
  const key = onboardingKey(session);
  const [connected, setConnected] = useState<boolean>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active) return;
    let current = true;
    void client.connections().then(
      (items) => {
        if (current) {
          setConnected(items.some((item) => item.state === 'connected'));
          setError('');
        }
      },
      () => {
        if (current) setError(t('settings.onboarding.couldNotReadConnectionStatus'));
      },
    );
    return () => {
      current = false;
    };
  }, [active, key]);
  return (
    <section className="onboarding-card" aria-label={t('settings.onboarding.getStarted')}>
      <p className="onboarding-intro">
        {t('settings.onboarding.hiIM')}
        {desktopAgentName(session.agent)}。<br />
        {t('settings.onboarding.youCanTryTheseNow')}
      </p>
      <ul>
        <li className={connected ? 'done' : ''}>
          <Icon name={connected ? 'check' : 'apps'} />
          <div>
            <strong>{t('settings.onboarding.connectSource')}</strong>
            <span>{t('settings.onboarding.connectWorkSources')}</span>
            {connected && <small>{t('settings.onboarding.connected')}</small>}
          </div>
          <button className="pill" onClick={() => onNavigate('connections')}>
            {connected ? t('settings.onboarding.view') : t('settings.onboarding.connect2')}
          </button>
        </li>
        <li>
          <Icon name="chat" />
          <div>
            <strong>{t('settings.onboarding.tellMeWhatYouRe')}</strong>
            <span>{t('settings.onboarding.shareYourPrioritiesUpcomingPlans')}</span>
          </div>
          <button
            className="pill"
            onClick={() => onCompose('我最近主要在忙：\n接下来最重要的是：\n希望 HH 帮我：')}
          >
            {t('settings.onboarding.startAConversation')}
          </button>
        </li>
        <li className={hasGoal ? 'done' : ''}>
          <Icon name={hasGoal ? 'check' : 'goals'} />
          <div>
            <strong>{t('settings.onboarding.giveMeAFirstTask')}</strong>
            <span>{t('settings.onboarding.pickSomethingToFollowOver')}</span>
            {hasGoal && <small>{t('settings.onboarding.goalCreated')}</small>}
          </div>
          <button className="pill" onClick={onGoal}>
            {hasGoal ? t('settings.onboarding.viewGoals') : t('settings.onboarding.seeIdeas')}
          </button>
        </li>
      </ul>
      {error && (
        <p className="run-muted" role="status">
          {error}
        </p>
      )}
      <button className="onboarding-card-close" onClick={onDismiss}>
        {t('settings.onboarding.dismiss')}
      </button>
    </section>
  );
}
