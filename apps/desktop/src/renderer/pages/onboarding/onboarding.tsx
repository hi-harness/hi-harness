import { FeedbackToast } from '../../ui/result-toast.js';
import { prefetchOnboardingConnections } from '../connections/connections.js';
import { transitionSetup } from './setup-transition.js';
import { hasSetup } from '../../app/desktop-presentation.js';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { localizeChannelPresentation } from '@hh/plugin-sdk/browser';
import { desktopAgentName, desktopLanguage, t } from '../../i18n/locale.js';
import {
  HarnessSetupProgress,
  setupHarness,
  setupLabel,
  useHarnessSetup,
} from '../harnesses/harness-setup-progress.js';
import { LoadingLabel } from '../../ui/loading.js';
import { CodexAccountButtons } from '../harnesses/codex-account.js';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  runtimeKinds,
  type AccountSessionView,
  type ChatProfile,
  type RuntimeKind,
} from '@hh/contracts';
import { LocalNameForm } from '../accounts/account-form.js';
import { accountRequest, desktopIdentity } from '../../host/account-client.js';
import { client, runtimeConnection, runtimeRecoveryRevision } from '../../host/chat-client.js';
import {
  harnessLabels,
  runtimeIcons,
  type CodexCliProgress,
} from '../harnesses/harness-settings.js';
import { SetupPage, SetupProgress } from './setup-frame.js';
import { EnvironmentProgress } from './installed-setup.js';
import { Icon, type IconName } from '../../ui/components.js';
import { useLaunchContent } from '../../app/launch-content.js';
import { onboardingKey, readOnboarding } from './onboarding-state.js';
import './onboarding.css';
import { FirstLogin, FirstConnectors } from '../../app/desktop-presentation.js';

import { SetupAfterHarness } from './setup-after-harness.js';

const codexInstallSelection = Symbol('codex-install-selection');

async function onboardingCodexStatus() {
  const status = await client.codexInstallation(true);
  const signedIn = !['unknown', 'signedOut'].includes(status.loginStatus);
  return {
    state: !status.currentVersion
      ? ('missing' as const)
      : signedIn || !status.requiresLocalLogin
        ? ('ready' as const)
        : ('login' as const),
    canInstall: status.canRepair,
    detail: '',
    path: status.pendingPath ?? status.runningPath,
    version: status.currentVersion ?? '',
    signedIn,
    ...(status.localAccountKey ? { localAccountKey: status.localAccountKey } : {}),
    usingLocalAccount: status.loginStatus === 'localChatgpt',
    preferLocalAccount: status.preferLocalAccount,
  };
}

type AgentScan = {
  key: string;
  catalog: { kind: RuntimeKind; read: ReturnType<typeof client.profiles> }[];
  detection: ReturnType<typeof client.harnessInstallations>;
  codex: Promise<Awaited<ReturnType<typeof onboardingCodexStatus>> | undefined>;
  profiles: ChatProfile[];
  pendingKinds: RuntimeKind[];
  failedKinds: RuntimeKind[];
  installed?: Awaited<ReturnType<typeof client.harnessInstallations>>;
  codexResult?: Awaited<ReturnType<typeof onboardingCodexStatus>> | undefined;
  detectionDone: boolean;
  codexDone: boolean;
};
function beginAgentScan(key: string, native: boolean): AgentScan {
  const catalog = runtimeKinds.map((kind) => ({ kind, read: client.profiles(kind, 'selection') }));
  const detection = client.harnessInstallations();
  const codex = native
    ? onboardingCodexStatus().catch(async (error) => {
        if (!(await detection).canManage) return undefined;
        throw error;
      })
    : Promise.resolve(undefined);
  const snapshot: AgentScan = {
    key,
    catalog,
    detection,
    codex,
    profiles: [],
    pendingKinds: [...runtimeKinds],
    failedKinds: [],
    detectionDone: false,
    codexDone: !native,
  };
  for (const { kind, read } of catalog)
    void read
      .then(
        (items) => {
          snapshot.profiles.push(...items.filter((item) => item.kind === kind));
        },
        () => {
          snapshot.failedKinds.push(kind);
        },
      )
      .finally(() => {
        snapshot.pendingKinds = snapshot.pendingKinds.filter((item) => item !== kind);
      });
  void detection
    .then(
      (value) => {
        snapshot.installed = value;
      },
      () => {},
    )
    .finally(() => {
      snapshot.detectionDone = true;
    });
  void codex
    .then(
      (value) => {
        snapshot.codexResult = value;
      },
      () => {},
    )
    .finally(() => {
      snapshot.codexDone = true;
    });
  return snapshot;
}

export function OnboardingGate({
  session,
  onUpdated,
  children,
}: {
  session: AccountSessionView;
  onUpdated: (session: AccountSessionView) => void;
  children: ReactNode;
}) {
  const scan = useRef<AgentScan>(undefined);
  const [revision, setRevision] = useState(0);
  const key = onboardingKey(session);
  useEffect(() => {
    void prefetchOnboardingConnections().pending.catch(() => {});
    scan.current ??= beginAgentScan(
      JSON.stringify([desktopIdentity(), 0, 0]),
      Boolean(desktopBridge()),
    );
  }, [key]);
  const [stage, setStage] = useState(() => readOnboarding(localStorage, key));
  useLaunchContent(stage === 'welcome');
  const [lastSelection, setLastSelection] = useState<string>();
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key) setStage(readOnboarding(localStorage, key));
    };
    window.addEventListener('storage', sync);
    setStage(readOnboarding(localStorage, key));
    return () => window.removeEventListener('storage', sync);
  }, [key]);
  const preferredKind = runtimeKinds.find((kind) => kind === localStorage.getItem(key + ':kind'));
  const profileKey = key + ':profile';
  const preferredProfile = localStorage.getItem(profileKey) ?? '';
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
  function advance(next: 'welcome' | 'agent' | 'access' | 'models' | 'guide') {
    if (next === 'guide') {
      void desktopBridge()
        ?.postMessage({ method: 'finishOnboarding' })
        .catch(() => {});
      localStorage.removeItem(key + ':kind');
    }
    if (next === 'guide') localStorage.removeItem(profileKey);
    localStorage.setItem(key, next);
    transitionSetup(() => setStage(next), next === 'guide');
  }
  function renderStage() {
    if (stage === 'welcome') {
      return (
        <SetupPage agentName={desktopAgentName(session.agent)}>
          <section className="onboarding-panel" aria-label={t('setup.askName')}>
            <SetupProgress step={1} />
            <LocalNameForm
              initialName={session.account.displayName}
              submitEmail={undefined}
              submit={async (displayName) => {
                if (displayName !== session.account.displayName) {
                  onUpdated(await accountRequest('updateProfile', { displayName }));
                }
                advance('agent');
              }}
            />
          </section>
        </SetupPage>
      );
    }
    if (stage === 'access' || stage === 'models')
      return (
        <SetupAfterHarness
          session={session}
          stage={stage}
          advance={advance}
          preferredKind={preferredKind}
          codexStatus={scan.current?.codex}
          preferredProfile={preferredProfile}
        />
      );
    if (stage !== 'agent') return children;
    return (
      <AgentSelection
        agentName={desktopAgentName(session.agent)}
        scan={scan}
        revision={revision}
        recheck={() => setRevision((value) => value + 1)}
        onBack={(selection) => {
          setLastSelection(selection);
          advance('welcome');
        }}
        initialProfile={
          lastSelection || preferredProfile || localStorage.getItem(key + ':kind') || ''
        }
        onEnter={(profileId, kind) => {
          setLastSelection(undefined);
          if (kind) localStorage.setItem(key + ':kind', kind);
          else localStorage.removeItem(key + ':kind');
          if (profileId) localStorage.setItem(profileKey, profileId);
          else localStorage.removeItem(profileKey);
          advance('access');
        }}
      />
    );
  }
  if (!['welcome', 'agent', 'access', 'models'].includes(stage ?? '')) return children;
  return (
    <SetupPage
      agentName={desktopAgentName(session.agent)}
      className={
        stage === 'welcome'
          ? 'onboarding'
          : stage === 'agent'
            ? 'onboarding onboarding-agent-select'
            : 'onboarding onboarding-agent-select setup-followup'
      }
    >
      {renderStage()}
    </SetupPage>
  );
}

function AgentSelection({
  agentName,
  initialProfile,
  scan,
  revision,
  recheck,
  onBack,
  onEnter,
}: {
  agentName: string;
  initialProfile: string;
  scan: React.RefObject<AgentScan | undefined>;
  revision: number;
  recheck(): void;
  onBack(selection: string): void;
  onEnter(profileId?: string, kind?: RuntimeKind): void;
}) {
  const bridge = useRef(desktopBridge()).current;
  const { reconnecting } = useSyncExternalStore(
    runtimeConnection.subscribe,
    runtimeConnection.getSnapshot,
  );
  const connectionRevision = runtimeRecoveryRevision();
  const [confirmedProfiles, setProfiles] = useState<ChatProfile[] | undefined>(
    scan.current?.profiles,
  );
  const profiles = confirmedProfiles ?? [];
  const [installed, setInstalled] = useState<Record<string, boolean>>(
    scan.current?.installed ?? {},
  );
  const [codex, setCodex] = useState<
    | {
        state: 'ready' | 'missing' | 'failed' | 'login';
        detail: string;
        canInstall: boolean;
        path?: string;
        version?: string;
        signedIn?: boolean;
        localAccountKey?: string;
        usingLocalAccount?: boolean;
        preferLocalAccount?: boolean;
      }
    | undefined
  >(scan.current?.codexResult);
  const [codexOpen, setCodexOpen] = useState(false);
  const [codexAction, setCodexAction] = useState<
    'install' | 'login' | 'choose' | 'local' | 'logout'
  >();
  const [codexError, setCodexError] = useState('');
  const codexActionPending = useRef(false);
  const recheckingLogin = useRef(false);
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
  const [unverified, setUnverified] = useState<RuntimeKind[]>(scan.current?.failedKinds ?? []);
  const [selection, setSelected] = useState<string | typeof codexInstallSelection>(initialProfile);
  const [failedKinds, setFailedKinds] = useState<RuntimeKind[]>([]);
  const [pendingKinds, setPendingKinds] = useState<readonly RuntimeKind[]>(
    scan.current?.pendingKinds ?? runtimeKinds,
  );
  const catalogPending = pendingKinds.length > 0;
  const [detectionPending, setDetectionPending] = useState(
    !scan.current?.detectionDone && Boolean(bridge),
  );
  const [codexPending, setCodexPending] = useState(!scan.current?.codexDone && Boolean(bridge));
  const setup = useHarnessSetup();
  const busy = Object.keys(setup.active).length > 0;
  const actionPending = useRef(false);
  const [error, setError] = useState('');
  const loading = catalogPending || detectionPending || codexPending;
  function checkingKind(kind: RuntimeKind) {
    return (
      pendingKinds.includes(kind) ||
      (kind === 'codex' && codexPending) ||
      ((kind === 'pi' || kind === 'openclaw' || kind === 'opencode') &&
        installed[kind] === undefined &&
        detectionPending)
    );
  }
  useLaunchContent(!checkingKind('codex'));
  const ready = profiles.filter(
    (item) =>
      !checkingKind(item.kind) &&
      installed[item.kind] !== false &&
      (item.availability === 'ready' || (item.kind === 'codex' && codex?.state === 'ready')) &&
      (item.kind !== 'codex' ||
        !bridge ||
        (!codexPending && !codex && !installed.canManage) ||
        codex?.state === 'ready'),
  );
  const selectable = [...ready];
  if (bridge && !checkingKind('codex') && codex?.state === 'login') {
    selectable.push(...profiles.filter((item) => item.kind === 'codex'));
  }
  const selected =
    selectable.find((item) =>
      selection === codexInstallSelection
        ? codexAction !== 'install' && item.kind === 'codex'
        : item.profileId === selection || item.kind === selection,
    )?.profileId ?? '';

  useEffect(() => {
    let active = true;
    const identity = desktopIdentity();
    const current = () => active && desktopIdentity() === identity;
    // Connection recovery is not a request to discard completed environment scans.
    const key = JSON.stringify([identity, revision, setup.revision]);
    if (scan.current?.key !== key) scan.current = beginAgentScan(key, Boolean(bridge));
    const snapshot = scan.current;
    setPendingKinds(snapshot.pendingKinds);
    setFailedKinds(snapshot.failedKinds);
    setDetectionPending(!snapshot.detectionDone);
    setCodexPending(!snapshot.codexDone);
    setUnverified([]);
    if (snapshot.installed) setInstalled(snapshot.installed);
    if (snapshot.codexResult) setCodex(snapshot.codexResult);
    setProfiles(snapshot.profiles);
    void Promise.all(
      snapshot.catalog.map(async ({ kind, read }) => {
        try {
          const items = await read;
          if (current())
            setProfiles((previous) => [
              ...(previous ?? []).filter((p) => p.kind !== kind),
              ...items.filter((p) => p.kind === kind),
            ]);
        } catch {
          if (current()) {
            setFailedKinds((previous) => [...previous, kind]);
            setProfiles((previous) => previous?.filter((p) => p.kind !== kind));
          }
        } finally {
          if (current()) setPendingKinds((previous) => previous.filter((item) => item !== kind));
        }
      }),
    );

    {
      const detection = snapshot.detection;
      void (async () => {
        try {
          const detected = await detection;
          if (current()) setInstalled(detected);
        } catch {
          if (!current()) return;
          setUnverified((previous) => [...previous, 'pi', 'codex', 'openclaw', 'opencode']);
        } finally {
          if (current()) setDetectionPending(false);
        }
      })();
      if (bridge)
        void (async () => {
          try {
            const status = await snapshot.codex;
            if (current()) setCodex(status);
          } catch {
            if (!current()) return;
            setUnverified((previous) => [...previous, 'codex']);
          } finally {
            if (current()) setCodexPending(false);
          }
        })();
    }
    return () => {
      active = false;
    };
  }, [revision, bridge, setup.revision]);
  useEffect(() => {
    setError('');
    setCodexError('');
  }, [connectionRevision]);
  const refreshCodex = useCallback(async () => {
    if (!bridge || !installed.canManage) return;
    const identity = desktopIdentity();
    scan.current = undefined;
    const status = await onboardingCodexStatus();
    if (desktopIdentity() !== identity) return;
    setCodex(status);
    if (status.state === 'ready' || status.state === 'login') {
      const items = await client.profiles('codex', 'selection');
      if (desktopIdentity() === identity) {
        setFailedKinds((previous) => previous.filter((kind) => kind !== 'codex'));
        setProfiles((previous) => [
          ...(previous ?? []).filter((item) => item.kind !== 'codex'),
          ...items,
        ]);
      }
    }
  }, [bridge, installed.canManage]);

  useEffect(() => {
    const refreshApplied = () => {
      if (!codexActionPending.current) void refreshCodex().catch(() => {});
    };
    window.addEventListener('hh-codex-cli-applied', refreshApplied);
    return () => {
      window.removeEventListener('hh-codex-cli-applied', refreshApplied);
    };
  }, [refreshCodex]);

  async function connect(kind: RuntimeKind) {
    if (
      actionPending.current ||
      (kind !== 'pi' && kind !== 'codex' && kind !== 'openclaw' && kind !== 'opencode')
    )
      return;
    actionPending.current = true;
    setError('');
    try {
      await setupHarness(kind, !!installed[kind]);
    } catch (error) {
      setError(
        t(
          error instanceof Error && error.message === 'harness_install_failed'
            ? 'settings.harnessSettings.installFailed'
            : 'settings.onboarding.setupIsUnconfirmedCheckThe',
        ),
      );
    } finally {
      actionPending.current = false;
    }
  }
  async function configureCodex(action: 'install' | 'login' | 'local' | 'logout', key?: string) {
    if (!bridge || !installed.canManage || codexActionPending.current || codexPending) return;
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
        await client.installHarness('codex');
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
            : action === 'local' || action === 'logout'
              ? 'settings.codexAccount.failed'
              : 'settings.harnessSettings.couldNotRepairCodexCheck',
        ),
      );
    } finally {
      if (recheckingLogin.current) {
        recheckingLogin.current = false;
        recheck();
      }
      codexActionPending.current = false;
      setCodexAction(undefined);
      setCodexProgress(null);
    }
  }
  async function checkAgain() {
    if (codexAction !== 'login') {
      recheck();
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

  return (
    <SetupPage className="onboarding onboarding-agent-select" agentName={agentName}>
      <section className="onboarding-panel" aria-label={t('settings.onboarding.selectAnAgent')}>
        <SetupProgress
          step={2}
          back={() => onBack(typeof selection === 'string' ? selection : 'codex')}
        />
        <div className="setup-form harness-pick">
          <div className="auth-title">
            <h2>
              {agentName}
              {t('settings.onboarding.chooseYourMainChatAgent')}
            </h2>
            <p role="status">
              {reconnecting
                ? t('desktop.chat.reconnecting')
                : ready.length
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
              const nativeCodex = kind === 'codex' && !!bridge && (!!codex || installed.canManage);
              const entries =
                nativeCodex && codex?.state === 'login'
                  ? selectable.filter((item) => item.kind === 'codex').slice(0, 1)
                  : ready.filter((item) => item.kind === kind);
              const progress = setup.active[kind];
              const managed = kind === 'openclaw' || kind === 'opencode';
              const checking = checkingKind(kind);
              const unavailableLabel = checking
                ? 'settings.onboarding.checking'
                : failedKinds.includes(kind) ||
                    (unverified.includes(kind) && installed[kind] === undefined)
                  ? 'settings.onboarding.unverified'
                  : (nativeCodex && codex?.state === 'missing') || (managed && !installed[kind])
                    ? 'settings.onboarding.notInstalled'
                    : profiles.some((item) => item.kind === kind) ||
                        (nativeCodex && codex?.state === 'failed')
                      ? 'settings.onboarding.needsConfiguration'
                      : 'settings.onboarding.disconnected';
              const renderRow = (item?: ChatProfile, showCodexControls = nativeCodex) => {
                const activeCodex = showCodexControls ? codex : undefined;
                const applyingLocal = activeCodex?.state === 'login' && codexAction === 'local';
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
                const checked =
                  (item && selected === item.profileId) ||
                  (showCodexControls && selection === codexInstallSelection);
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
                    ) : !item && !showLogin && !progress ? (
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
                      aria-checked={Boolean(checked)}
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
                    className={expanded || progress ? 'harness-pick-expanded' : undefined}
                    onClickCapture={
                      showCodexControls && !busy && !checking
                        ? () => setSelected(item?.profileId ?? codexInstallSelection)
                        : undefined
                    }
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
                          aria-checked={Boolean(checked)}
                          disabled={!item || !!busy || checking || applyingLocal}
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
                          disabled={reconnecting || !!busy || !!codexAction || codexPending}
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
                          disabled={reconnecting || !!busy || !!codexAction || codexPending}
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
                      ) : (managed || kind === 'pi' || kind === 'codex') &&
                        !item &&
                        installed[kind] !== undefined &&
                        (installed[kind] || installed.canManage) ? (
                        <button
                          className="pill"
                          disabled={!!busy || reconnecting || detectionPending}
                          onClick={() => void connect(kind)}
                        >
                          {progress ? (
                            <LoadingLabel>{setupLabel(progress)}</LoadingLabel>
                          ) : (
                            t(
                              installed[kind]
                                ? 'settings.onboarding.connect'
                                : 'settings.harnessSettings.installCli',
                            )
                          )}
                        </button>
                      ) : null}
                    </div>
                    {progress && (
                      <div className="harness-pick-drawer">
                        <HarnessSetupProgress progress={progress} />
                      </div>
                    )}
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
                              <div className="onboarding-account-actions">
                                <CodexAccountButtons
                                  local={activeCodex?.usingLocalAccount === true}
                                  signedIn={showSignedIn}
                                  localKey={activeCodex?.localAccountKey}
                                  disabled={reconnecting || !!busy || !!codexAction}
                                  onLocal={(key) => void configureCodex('local', key)}
                                  onBrowser={() => void configureCodex('login')}
                                />
                                {showSignedIn && (
                                  <button
                                    className="account-link onboarding-sign-out"
                                    disabled={reconnecting || !!busy || !!codexAction}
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
                              </div>
                            )}
                            {codexAction === 'local' && (
                              <p role="status">{t('settings.codexAccount.usingLocal')}</p>
                            )}
                            {activeCodex?.state === 'failed' && activeCodex.detail && (
                              <p>{activeCodex.detail}</p>
                            )}
                            {missingCli && (
                              <div className="harness-pick-account-actions">
                                {activeCodex.canInstall && (
                                  <button
                                    className="pill primary"
                                    disabled={reconnecting || !!busy || !!codexAction}
                                    onClick={() => void configureCodex('install')}
                                  >
                                    {t('settings.version.downloadNow')}
                                  </button>
                                )}
                              </div>
                            )}
                          </>
                        )}
                        {codexError && <FeedbackToast tone="danger">{codexError}</FeedbackToast>}
                      </div>
                    )}
                    {showCodexControls && !expanded && codexError && (
                      <FeedbackToast tone="danger">{codexError}</FeedbackToast>
                    )}
                  </div>
                );
              };
              if (checking && !entries.length && !progress && !codexAction)
                return (
                  <div key={kind} className="harness-pick-row off" aria-busy="true">
                    <img src={runtimeIcons[kind]} alt="" />
                    <strong>{harnessLabels[kind]}</strong>
                    <small role="status">
                      <LoadingLabel>{t('settings.onboarding.checking')}</LoadingLabel>
                    </small>
                  </div>
                );
              return entries.length
                ? entries.map((item, index) => renderRow(item, nativeCodex && index === 0))
                : renderRow();
            })}
          </div>
          <p className="harness-pick-note">
            {t('settings.onboarding.otherConnectedAgentsStayAvailable')}
          </p>
          {!reconnecting && unverified.length > 0 && (
            <FeedbackToast blocking>
              {t('settings.onboarding.someLocalAgentsCouldNot')}
            </FeedbackToast>
          )}
          {!reconnecting && (error || (!loading && failedKinds.length === runtimeKinds.length)) && (
            <FeedbackToast tone="danger">
              {error || t('settings.onboarding.couldNotVerifyAgentStatus')}
            </FeedbackToast>
          )}
          <footer className="setup-nav-actions">
            <button
              className="account-link"
              disabled={!!busy || loading || (!!codexAction && codexAction !== 'login')}
              onClick={() => void checkAgain()}
            >
              {t('settings.onboarding.checkAgain')}
            </button>
            <button
              className="pill primary auth-submit"
              disabled={!!busy || !selected}
              onClick={() =>
                onEnter(
                  selected || undefined,
                  selectable.find((entry) => entry.profileId === selected)?.kind,
                )
              }
            >
              {t('settings.accountForm.next')}
            </button>
            <button className="account-link" disabled={!!busy} onClick={() => onEnter()}>
              {t('setup.skip')}
            </button>
          </footer>
        </div>
      </section>
    </SetupPage>
  );
}

function WelcomeAction({
  title,
  description,
  icon,
  done = false,
  onClick,
}: {
  title: string;
  description: string;
  icon: IconName;
  done?: boolean;
  onClick(): void;
}) {
  return (
    <li>
      <button type="button" className="welcome-action" onClick={onClick}>
        <span className="welcome-action-icon">
          <Icon name={icon} />
        </span>
        <span className="welcome-action-copy">
          <strong>{title}</strong>
          <span>{description}</span>
        </span>
        <span className="welcome-action-indicator" data-done={done}>
          <Icon name={done ? 'check' : 'chevron'} />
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
  const [connections, setConnections] = useState<Awaited<ReturnType<typeof client.connections>>>(
    [],
  );
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active) return;
    let current = true;
    void client.connections().then(
      (items) => {
        if (current) {
          setConnections(items.filter((item) => item.state === 'connected'));
          setError('');
        }
      },
      () => {
        if (current) {
          setConnections([]);
          setError(t('settings.onboarding.couldNotReadConnectionStatus'));
        }
      },
    );
    return () => {
      current = false;
    };
  }, [active, key]);
  const language = desktopLanguage();
  const connectedApps = [
    ...new Set(
      connections.map((item) => localizeChannelPresentation(item.presentation, language).name),
    ),
  ];
  return (
    <section className="onboarding-card" aria-label={t('settings.onboarding.getStarted')}>
      <p className="bubble assistant onboarding-intro">
        {t('settings.onboarding.welcomeGreeting', { name: desktopAgentName(session.agent) })}
      </p>
      <div className="welcome-choices">
        <div className="welcome-choices-heading">
          <strong>{t('settings.onboarding.startQuestion')}</strong>
          <button
            type="button"
            className="welcome-dismiss"
            onClick={onDismiss}
            aria-label={t('settings.onboarding.dismiss')}
            data-ui-tooltip={t('settings.onboarding.dismiss')}
          >
            <Icon name="close" />
          </button>
        </div>
        <ul>
          <WelcomeAction
            title={t(
              connectedApps.length
                ? 'settings.onboarding.viewConnections'
                : 'settings.onboarding.connectSource',
            )}
            description={
              error ||
              (connectedApps.length
                ? t('settings.onboarding.connectedApps', {
                    names: new Intl.ListFormat(language).format(connectedApps),
                  })
                : t('settings.onboarding.connectWorkSources'))
            }
            done={connectedApps.length > 0}
            icon="apps"
            onClick={() => onNavigate('connections')}
          />
          <WelcomeAction
            title={t('settings.onboarding.writeUpdate')}
            description={t('settings.onboarding.shareYourPrioritiesUpcomingPlans')}
            icon="chat"
            onClick={() => onCompose(t('settings.onboarding.updateDraft'))}
          />
          <WelcomeAction
            title={t(hasGoal ? 'settings.onboarding.viewGoals' : 'settings.onboarding.seeIdeas')}
            description={t(
              hasGoal
                ? 'settings.onboarding.goalCreated'
                : 'settings.onboarding.pickSomethingToFollowOver',
            )}
            icon="goals"
            done={hasGoal}
            onClick={onGoal}
          />
        </ul>
      </div>
    </section>
  );
}
