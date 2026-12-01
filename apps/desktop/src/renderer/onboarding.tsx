import { hasSetup } from './desktop-presentation.js';
import { desktopBridge } from './desktop-bridge.js';
import { desktopAgentName, t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { CodexAccountButtons } from './codex-account.js';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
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
import { EnvironmentProgress } from './installed-setup.js';
import { Icon, type IconName } from './components.js';
import { useLaunchContent } from './launch-content.js';
import { onboardingKey, readOnboarding } from './onboarding-state.js';
import './onboarding.css';
import { FirstLogin, FirstConnectors } from './desktop-presentation.js';

const codexInstallSelection = Symbol('codex-install-selection');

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
  const bridge = useRef(desktopBridge()).current;
  const [profiles, setProfiles] = useState<ChatProfile[]>([]);
  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  const [codex, setCodex] = useState<{
    state: 'ready' | 'missing' | 'failed' | 'login';
    detail: string;
    canInstall: boolean;
    path?: string;
    version?: string;
    signedIn?: boolean;
    localAccountKey?: string;
    usingLocalAccount?: boolean;
    preferLocalAccount?: boolean;
  }>();
  const [codexOpen, setCodexOpen] = useState(false);
  const [codexAction, setCodexAction] = useState<
    'install' | 'login' | 'choose' | 'local' | 'logout'
  >();
  const [codexError, setCodexError] = useState('');
  const codexActionPending = useRef(false);
  const recheckingLogin = useRef(false);
  const attemptedLocal = useRef<string | undefined>(undefined);
  const [codexProgress, setCodexProgress] = useState<CodexCliProgress | null>(null);
  useEffect(() => {
    const update = (event: Event) => {
      const progress = (event as CustomEvent<CodexCliProgress | null>).detail;
      if (codexActionPending.current && !progress) return;
      setCodexProgress(progress);
    };
    window.addEventListener('hh-codex-cli-progress', update);
    return () => window.removeEventListener('hh-codex-cli-progress', update);
  }, []);
  const [unverified, setUnverified] = useState<RuntimeKind[]>([]);
  const [selection, setSelected] = useState<string | typeof codexInstallSelection>('');
  const [catalogPending, setCatalogPending] = useState(true);
  const [detectionPending, setDetectionPending] = useState(Boolean(bridge));
  const [codexPending, setCodexPending] = useState(Boolean(bridge));
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState('');
  const actionPending = useRef(false);
  const [error, setError] = useState('');
  const loading = catalogPending || detectionPending || codexPending;
  const ready = profiles.filter(
    (item) =>
      item.availability === 'ready' &&
      (item.kind !== 'codex' || !bridge || codex?.state === 'ready'),
  );
  const selectable = [...ready];
  if (bridge && codex?.state === 'login') {
    selectable.push(...profiles.filter((item) => item.kind === 'codex'));
  }
  const selected =
    selectable.find((item) =>
      selection === codexInstallSelection
        ? codexAction !== 'install' && item.kind === 'codex'
        : item.profileId === selection,
    )?.profileId ?? '';

  useEffect(() => {
    let active = true;
    const identity = desktopIdentity();
    const current = () => active && desktopIdentity() === identity;
    setCatalogPending(true);
    setDetectionPending(Boolean(bridge));
    setCodexPending(Boolean(bridge));
    setUnverified([]);
    setError('');

    const catalogRead = client
      .profiles()
      .then((items) => {
        if (current()) setProfiles(items);
      })
      .catch(() => {
        if (!current()) return;
        setProfiles([]);
        setError(t('settings.onboarding.couldNotVerifyAgentStatus'));
      })
      .finally(() => {
        if (current()) setCatalogPending(false);
      });

    if (bridge) {
      void (async () => {
        try {
          const detected = (await bridge.postMessage({
            method: 'detectHarnesses',
            identity,
          })) as Record<string, boolean>;
          if (current()) setInstalled(detected);
        } catch {
          if (!current()) return;
          setInstalled({});
          setUnverified((previous) => [...previous, 'openclaw', 'opencode']);
        } finally {
          if (current()) setDetectionPending(false);
        }
      })();
      void (async () => {
        try {
          const status = (await bridge.postMessage({
            method: 'onboardingCodexStatus',
            identity,
          })) as NonNullable<typeof codex>;
          if (!current()) return;
          setCodex(status);
          // A path repair can restart the worker after the initial catalog read.
          if (status.state === 'ready') {
            await catalogRead;
            if (!current()) return;
            const updated = await client.profiles('codex');
            if (current())
              setProfiles((previous) => [
                ...previous.filter((item) => item.kind !== 'codex'),
                ...updated,
              ]);
          }
        } catch {
          if (!current()) return;
          setCodex(undefined);
          setUnverified((previous) => [...previous, 'codex']);
        } finally {
          if (current()) setCodexPending(false);
        }
      })();
    }
    return () => {
      active = false;
    };
  }, [revision, bridge]);
  const refreshCodex = useCallback(async () => {
    if (!bridge) return;
    const identity = desktopIdentity();
    const status = (await bridge.postMessage({
      method: 'onboardingCodexStatus',
      identity,
    })) as NonNullable<typeof codex>;
    if (desktopIdentity() !== identity) return;
    setCodex(status);
    if (status.state === 'ready' || status.state === 'login') {
      const items = await client.profiles('codex');
      if (desktopIdentity() === identity) {
        setProfiles((previous) => [...previous.filter((item) => item.kind !== 'codex'), ...items]);
      }
    }
  }, [bridge]);

  useEffect(() => {
    const refreshApplied = () => {
      if (!codexActionPending.current) void refreshCodex().catch(() => {});
    };
    const refreshFocus = () => {
      if (actionPending.current || codexActionPending.current) return;
      if (codexOpen) refreshApplied();
      else setRevision((value) => value + 1);
    };
    window.addEventListener('focus', refreshFocus);
    window.addEventListener('hh-codex-cli-applied', refreshApplied);
    return () => {
      window.removeEventListener('focus', refreshFocus);
      window.removeEventListener('hh-codex-cli-applied', refreshApplied);
    };
  }, [codexOpen, refreshCodex]);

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
  async function configureCodex(
    action: 'install' | 'login' | 'choose' | 'local' | 'logout',
    key?: string,
  ) {
    if (!bridge || codexActionPending.current || codexPending) return;
    codexActionPending.current = true;
    if (action === 'install') {
      setCodexOpen(true);
      if (codex?.state === 'missing') setSelected(codexInstallSelection);
    }
    setCodexAction(action);
    setCodexProgress(null);
    setCodexError('');
    try {
      if (action === 'install') {
        await bridge.postMessage({
          method: 'repairCodexCli',
          waitForActivation: true,
          identity: desktopIdentity(),
        });
      } else if (action === 'choose') {
        await bridge.postMessage({
          method: 'chooseCodexCli',
          waitForActivation: true,
          identity: desktopIdentity(),
        });
      } else {
        await bridge.postMessage({
          method: 'changeCodexAccount',
          mode: action === 'login' ? 'browser' : action,
          ...(action === 'local' ? { key } : {}),
          waitForActivation: true,
          identity: desktopIdentity(),
        });
      }
      await refreshCodex();
    } catch {
      if (action === 'login' && recheckingLogin.current) return;
      if (action === 'install')
        setSelected((current) => (current === codexInstallSelection ? '' : current));
      setCodexError(
        t(
          action === 'login'
            ? 'settings.onboarding.codexSignInFailed'
            : action === 'choose'
              ? 'settings.onboarding.invalidCodexCli'
              : action === 'local' || action === 'logout'
                ? 'settings.codexAccount.failed'
                : 'settings.harnessSettings.couldNotRepairCodexCheck',
        ),
      );
    } finally {
      if (recheckingLogin.current) {
        recheckingLogin.current = false;
        setRevision((value) => value + 1);
      }
      codexActionPending.current = false;
      setCodexAction(undefined);
      setCodexProgress(null);
    }
  }
  useEffect(() => {
    const key = codex?.localAccountKey;
    if (
      codex?.state !== 'login' ||
      !key ||
      !codex.preferLocalAccount ||
      codexPending ||
      codexActionPending.current
    )
      return;
    if (attemptedLocal.current === key) return;
    attemptedLocal.current = key;
    void configureCodex('local', key);
  }, [codex, codexPending]);

  async function checkAgain() {
    if (codexAction !== 'login') {
      setRevision((value) => value + 1);
      return;
    }
    if (recheckingLogin.current) return;
    recheckingLogin.current = true;
    try {
      await bridge!.postMessage({ method: 'cancelCodexLogin', identity: desktopIdentity() });
      // The original sign-in settles after the native process exits, then refreshes status.
    } catch {
      recheckingLogin.current = false;
      setCodexError(t('settings.onboarding.setupIsUnconfirmedCheckThe'));
    }
  }

  async function enter() {
    if (actionPending.current || !selected) return;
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
    <main className="onboarding onboarding-agent-select">
      <aside className="welcome-story">
        <div className="welcome-wordmark">
          hi harness<span>{t('settings.onboarding.yourPersonalAssistant')}</span>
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
              {ready.length
                ? t('settings.onboarding.foundReadyAgentsChooseOne', { length: ready.length })
                : loading
                  ? t('settings.onboarding.checkingAvailableAgents')
                  : t('settings.onboarding.noAgentIsReadyYet')}
            </p>
          </div>
          <div
            className="harness-pick-list"
            role="radiogroup"
            aria-label={t('settings.onboarding.mainChatAgent')}
          >
            {runtimeKinds.map((kind) => {
              const nativeCodex = kind === 'codex' && !!bridge;
              const entries =
                nativeCodex && codex?.state === 'login'
                  ? selectable.filter((item) => item.kind === 'codex').slice(0, 1)
                  : ready.filter((item) => item.kind === kind);
              const managed = kind === 'openclaw' || kind === 'opencode';
              const checking =
                catalogPending || (nativeCodex && codexPending) || (managed && detectionPending);
              const unavailableLabel = checking
                ? 'settings.onboarding.checking'
                : error || unverified.includes(kind)
                  ? 'settings.onboarding.unverified'
                  : (nativeCodex && codex?.state === 'missing') || (managed && !installed[kind])
                    ? 'settings.onboarding.notInstalled'
                    : profiles.some((item) => item.kind === kind) ||
                        (nativeCodex && codex?.state === 'failed')
                      ? 'settings.onboarding.needsConfiguration'
                      : 'settings.onboarding.disconnected';
              const renderRow = (item?: ChatProfile, showCodexControls = nativeCodex) => {
                const activeCodex = showCodexControls ? codex : undefined;
                const applyingLocal =
                  activeCodex?.state === 'login' &&
                  activeCodex.preferLocalAccount &&
                  !!activeCodex.localAccountKey &&
                  (attemptedLocal.current !== activeCodex.localAccountKey ||
                    codexAction === 'local');
                const showSignedIn = activeCodex?.signedIn === true;
                const showLogin = activeCodex?.state === 'login' && !showSignedIn && !applyingLocal;
                const loginAccountKey = showLogin ? activeCodex.localAccountKey : undefined;
                const missingCli = activeCodex?.state === 'missing';
                const repairCli = activeCodex?.state === 'failed' && activeCodex.canInstall;
                const expanded = showCodexControls && codexOpen;
                const installingSelectedCodex =
                  showCodexControls &&
                  codexAction === 'install' &&
                  selection === codexInstallSelection;
                const checked = selected === item?.profileId || installingSelectedCodex;
                const contents = (
                  <>
                    <img src={runtimeIcons[kind]} alt="" />
                    <strong>
                      {harnessLabels[kind]}
                      {item && entries.length > 1 && <small>{item.profileId}</small>}
                    </strong>
                    {showSignedIn ? (
                      <small className="ready">{t('settings.codexAccount.signedIn')}</small>
                    ) : applyingLocal ? (
                      <small role="status">{t('settings.onboarding.checking')}</small>
                    ) : missingCli ? (
                      <small>{t('settings.onboarding.downloadCodexHint')}</small>
                    ) : item && !showLogin ? (
                      <small className="ready">{t('settings.onboarding.ready')}</small>
                    ) : !item && !showLogin ? (
                      <small>{t(unavailableLabel)}</small>
                    ) : null}
                    {(item || installingSelectedCodex) && (
                      <span className="harness-pick-radio" aria-hidden="true" />
                    )}
                  </>
                );
                if (item && !activeCodex)
                  return (
                    <button
                      key={item.profileId}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={!!busy}
                      className="harness-pick-row"
                      onClick={() => setSelected(item.profileId)}
                    >
                      {contents}
                    </button>
                  );

                return (
                  <div
                    key={item?.profileId ?? kind}
                    className={expanded ? 'harness-pick-expanded' : undefined}
                    data-selected={checked}
                  >
                    <div
                      className={
                        item || installingSelectedCodex
                          ? 'harness-pick-row with-configure'
                          : 'harness-pick-row off'
                      }
                    >
                      {item || installingSelectedCodex ? (
                        <button
                          type="button"
                          role="radio"
                          className="harness-pick-choice"
                          aria-checked={checked}
                          disabled={!item || !!busy}
                          onClick={item && (() => setSelected(item.profileId))}
                        >
                          {contents}
                        </button>
                      ) : (
                        contents
                      )}
                      {showLogin && (
                        <button
                          className="pill primary"
                          disabled={!!busy || !!codexAction || codexPending}
                          onClick={() =>
                            loginAccountKey
                              ? void configureCodex('local', loginAccountKey)
                              : void configureCodex('login')
                          }
                        >
                          {codexAction === 'login' || codexAction === 'local' ? (
                            <LoadingLabel>{t('settings.accountForm.signIn')}</LoadingLabel>
                          ) : (
                            t('settings.accountForm.signIn')
                          )}
                        </button>
                      )}
                      {repairCli && codexAction !== 'install' && (
                        <button
                          className="pill primary"
                          disabled={!!busy || !!codexAction || codexPending}
                          onClick={() => void configureCodex('install')}
                        >
                          {t('settings.installedSetup.repairOrReinstallCodex')}
                        </button>
                      )}
                      {activeCodex ? (
                        <button
                          className="pill"
                          aria-expanded={expanded}
                          aria-controls="onboarding-codex"
                          disabled={!!busy}
                          onClick={() => setCodexOpen((open) => !open)}
                        >
                          {t('settings.onboarding.configure')}
                        </button>
                      ) : managed && installed[kind] && bridge ? (
                        <button
                          className="pill"
                          disabled={!!busy || detectionPending}
                          onClick={() => void connect(kind)}
                        >
                          {busy === kind ? (
                            <LoadingLabel>{t('settings.onboarding.connecting')}</LoadingLabel>
                          ) : (
                            t('settings.onboarding.connect')
                          )}
                        </button>
                      ) : null}
                    </div>
                    {expanded && (
                      <div id="onboarding-codex" className="harness-pick-drawer">
                        {codexAction === 'install' ? (
                          codexProgress ? (
                            <EnvironmentProgress progress={codexProgress} />
                          ) : (
                            <LoadingLabel>
                              {t('settings.installedSetup.installingCodex')}
                            </LoadingLabel>
                          )
                        ) : codexPending ? (
                          <LoadingLabel>
                            {t('settings.installedSetup.checkingTheCodexEnvironment')}
                          </LoadingLabel>
                        ) : (
                          <>
                            {activeCodex?.path && activeCodex.version && (
                              <dl className="harness-pick-cli-details">
                                <dt>{t('settings.codexAccount.cliPath')}</dt>
                                <dd>
                                  <code>{activeCodex.path}</code>
                                </dd>
                                <dt>{t('settings.onboarding.codexCliVersion')}</dt>
                                <dd>
                                  <code>{activeCodex.version}</code>
                                </dd>
                              </dl>
                            )}
                            {(showSignedIn || showLogin) && (
                              <>
                                <CodexAccountButtons
                                  local={activeCodex?.usingLocalAccount === true}
                                  signedIn={showSignedIn}
                                  localKey={activeCodex?.localAccountKey}
                                  disabled={!!busy || !!codexAction}
                                  onLocal={(key) => void configureCodex('local', key)}
                                  onBrowser={() => void configureCodex('login')}
                                />
                                {showSignedIn && (
                                  <button
                                    className="account-link"
                                    disabled={!!busy || !!codexAction}
                                    onClick={() => void configureCodex('logout')}
                                  >
                                    {t('settings.codexAccount.signOut')}
                                  </button>
                                )}
                                {codexAction === 'login' && (
                                  <LoadingLabel>
                                    {t('settings.codexAccount.waitBrowser')}
                                  </LoadingLabel>
                                )}
                              </>
                            )}
                            {codexAction === 'local' && (
                              <p role="status">{t('settings.codexAccount.applying')}</p>
                            )}
                            {activeCodex?.detail && !missingCli && !showLogin && (
                              <p>{activeCodex.detail}</p>
                            )}
                            {missingCli && (
                              <div className="harness-pick-account-actions">
                                <button
                                  className="pill"
                                  disabled={!!codexAction}
                                  onClick={() => void configureCodex('choose')}
                                >
                                  {t('settings.onboarding.chooseCodexCli')}
                                </button>
                                {activeCodex.canInstall && (
                                  <button
                                    className="pill primary"
                                    disabled={!!busy || !!codexAction}
                                    onClick={() => void configureCodex('install')}
                                  >
                                    {t('settings.version.downloadNow')}
                                  </button>
                                )}
                              </div>
                            )}
                          </>
                        )}
                        {codexError && (
                          <p className="runtime-error" role="alert">
                            {codexError}
                          </p>
                        )}
                      </div>
                    )}
                    {showCodexControls && !expanded && codexError && (
                      <p className="runtime-error" role="alert">
                        {codexError}
                      </p>
                    )}
                  </div>
                );
              };
              return entries.length
                ? entries.map((item, index) => renderRow(item, nativeCodex && index === 0))
                : renderRow();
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
            disabled={!!busy || !selected}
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
              disabled={!!busy || loading || (!!codexAction && codexAction !== 'login')}
              onClick={() => void checkAgain()}
            >
              {t('settings.onboarding.checkAgain')}
            </button>
            {(loading || !selected || error) && (
              <button className="account-link" disabled={!!busy} onClick={() => onEnter()}>
                {t('settings.onboarding.openHhAndSetUp')}
              </button>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}

function WelcomeAction({
  title,
  description,
  action,
  icon,
  completed,
  onClick,
}: {
  title: string;
  description: string;
  action: string;
  icon: IconName;
  completed?: string | undefined;
  onClick(): void;
}) {
  return (
    <li>
      <button type="button" className="welcome-action" onClick={onClick}>
        <span className={'welcome-action-icon' + (completed ? ' done' : '')}>
          <Icon name={completed ? 'check' : icon} />
        </span>
        <span className="welcome-action-copy">
          <strong>{title}</strong>
          <span>{description}</span>
          {completed && <small>{completed}</small>}
        </span>
        <span className="welcome-action-link">
          {action}
          <Icon name="arrow" />
        </span>
      </button>
    </li>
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
        {t('settings.onboarding.welcomeGreeting', { name: desktopAgentName(session.agent) })}
        <br />
        {t('settings.onboarding.youCanTryTheseNow')}
      </p>
      <ul>
        <WelcomeAction
          title={t('settings.onboarding.connectSource')}
          description={t('settings.onboarding.connectWorkSources')}
          icon="apps"
          action={t(
            connected ? 'settings.onboarding.viewConnections' : 'settings.onboarding.connect2',
          )}
          completed={connected ? t('settings.onboarding.connected') : undefined}
          onClick={() => onNavigate('connections')}
        />
        <WelcomeAction
          title={t('settings.onboarding.tellMeWhatYouRe')}
          description={t('settings.onboarding.shareYourPrioritiesUpcomingPlans')}
          icon="chat"
          action={t('settings.onboarding.writeUpdate')}
          onClick={() => onCompose('我最近主要在忙：\n接下来最重要的是：\n希望 hi harness 帮我：')}
        />
        <WelcomeAction
          title={t('settings.onboarding.giveMeAFirstTask')}
          description={t('settings.onboarding.pickSomethingToFollowOver')}
          icon="goals"
          action={t(hasGoal ? 'settings.onboarding.viewGoals' : 'settings.onboarding.seeIdeas')}
          completed={hasGoal ? t('settings.onboarding.goalCreated') : undefined}
          onClick={onGoal}
        />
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
