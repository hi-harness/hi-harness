import { desktopBridge } from './desktop-bridge.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectionFailure, ConnectionProgress } from './connection-progress.js';
import { desktopIdentity } from './account-client.js';
import { client } from './chat-client.js';
import { t } from './locale.js';

type Action =
  | 'dingtalkConnect'
  | 'dingtalkAddAccount'
  | 'dingtalkRefreshAccount'
  | 'dingtalkSignOut'
  | 'dingtalkStatus';

const phases = {
  checkingCLI: 'settings.dingtalk.checkingCLI',
  downloading: 'settings.dingtalk.downloading',
  installing: 'settings.dingtalk.installing',
  checkingLogin: 'settings.dingtalk.checkingLogin',
  signingOut: 'settings.dingtalk.signingOut',
  authorizing: 'settings.dingtalk.authorizing',
  verifyingLogin: 'settings.dingtalk.verifyingLogin',
} as const;
type Progress = {
  phase: keyof typeof phases;
  startedAt: number;
  limit?: number;
  percent?: number;
  cancelId?: string;
};

function connectionError(cause: unknown, action?: Action) {
  switch (cause instanceof Error ? cause.message : '') {
    case 'dingtalk_channel_failed':
      return t('settings.dingtalk.channelFailed');
    case 'dingtalk_download_timeout':
      return t('settings.dingtalk.downloadTimeout');
    case 'dingtalk_login_timeout':
      return t('settings.dingtalk.loginTimeout');
    case 'dingtalk_status_timeout':
      return t('settings.dingtalk.statusTimeout');
    case 'dingtalk_refresh_failed':
      return t('settings.dingtalk.refreshFailed');
    case 'dingtalk_logout_failed':
      return t('settings.dingtalk.logoutFailed');
    case 'dingtalk_install_failed':
      return t('settings.dingtalk.installFailed');
    case 'dingtalk_cli_missing':
    case 'dingtalk_windows_cli_version':
      return t('settings.dingtalk.windowsCliRequired');
    case 'dingtalk_status_failed':
      return t('settings.dingtalk.statusFailed');
    default:
      return action === 'dingtalkSignOut'
        ? t('settings.dingtalk.logoutFailed')
        : t('settings.dingtalk.loginFailed');
  }
}

type LoginStatus = {
  authenticated: boolean;
  accounts: {
    id: string;
    accountName?: string;
    userId: string;
    organizationName?: string;
    organizationId: string;
    authorizationExpiresAt?: number;
    authorizationExpired: boolean;
  }[];
  cliName?: string;
  cliVersion?: string;
};

export type DingTalkStatusCache = {
  dingTalk?: LoginStatus;
  dingTalkRead?: Promise<LoginStatus>;
};

async function sharedAccountRequest(action: string, profile?: string, attemptId?: string) {
  const result = (await client.pluginRequest('dingtalk-settings', 'POST', '/accounts', {
    action,
    ...(profile === undefined ? {} : { profile }),
    ...(attemptId === undefined ? {} : { attemptId }),
  })) as LoginStatus & {
    error?: string;
    pending?: string;
    progress?: Progress;
    cancelled?: boolean;
  };
  if (result.error) throw new Error(result.error);
  return result;
}

async function invoke(
  method: Action,
  options: {
    profile?: string | undefined;
    attemptId?: string;
    onInstall?: (installing: boolean) => void;
    onProgress?: (progress: Progress) => void;
  } = {},
) {
  const { profile, attemptId, onInstall, onProgress } = options;
  const actions = {
    dingtalkStatus: 'status',
    dingtalkConnect: 'connect',
    dingtalkAddAccount: 'add',
    dingtalkRefreshAccount: 'refresh',
    dingtalkSignOut: 'logout',
  } as const;
  const identity = desktopIdentity();
  async function run() {
    let result = await sharedAccountRequest(actions[method], profile, attemptId);
    while (result.pending) {
      if (result.progress) onProgress?.(result.progress);
      await new Promise((resolve) => setTimeout(resolve, 750));
      if (identity !== desktopIdentity()) throw new Error('identity_changed');
      result = await sharedAccountRequest('poll', undefined, result.pending);
    }
    if (identity !== desktopIdentity()) throw new Error('identity_changed');
    return result;
  }
  let status = await run();
  if (status.cancelled) return status;
  if (!status.cliName && method !== 'dingtalkStatus') {
    const native = desktopBridge();
    if (native && attemptId && (method === 'dingtalkConnect' || method === 'dingtalkAddAccount')) {
      onInstall?.(true);
      const installed = await native.postMessage({
        method: 'dingtalkInstallCli',
        attemptId,
        identity,
      });
      if (identity !== desktopIdentity()) throw new Error('identity_changed');
      if (installed === false) return status;
      onInstall?.(false);
      status = await run();
    }
    if (!status.cliName)
      throw new Error(native ? 'dingtalk_install_failed' : 'dingtalk_cli_missing');
  }
  try {
    if (status.authenticated) await client.connectChannel('dingtalk');
    else if (method === 'dingtalkSignOut') await client.disconnectChannel('dingtalk', true);
  } catch {
    throw new Error('dingtalk_channel_failed');
  }
  return status;
}

export function useDingTalkConnection(cache: DingTalkStatusCache, enabled: boolean) {
  const [login, setLogin] = useState(cache.dingTalk);
  const [phase, setPhase] = useState<'connecting' | 'unknown'>();
  const state =
    phase ?? (login ? (login.authenticated ? 'connected' : 'disconnected') : 'checking');
  const cli = login?.cliName ? { name: login.cliName, version: login.cliVersion } : undefined;
  const [progress, setProgress] = useState<Progress>();
  const [cancelling, setCancelling] = useState<string>();
  const showingProgress = state === 'connecting' && progress;
  const [retryAction, setRetryAction] = useState<{
    action: 'dingtalkConnect' | 'dingtalkAddAccount' | 'dingtalkRefreshAccount';
    profile: string | undefined;
  }>();
  const [error, setError] = useState('');
  const revision = useRef(0);
  const activeAction = useRef<Action | undefined>(undefined);
  const installingCli = useRef(false);
  const showStatus = useCallback(
    (status: LoginStatus) => {
      cache.dingTalk = status;
      setLogin(status);
      setPhase(undefined);
    },
    [cache],
  );

  const refresh = useCallback(async () => {
    if (activeAction.current) return;
    const request = ++revision.current;
    const read = (cache.dingTalkRead ??= invoke('dingtalkStatus', {
      onProgress(progress) {
        if (revision.current !== request) return;
        setPhase('connecting');
        setProgress(progress);
      },
    }));
    try {
      const status = await read;
      if (revision.current === request) {
        showStatus(status);
        setError('');
      }
    } catch (cause) {
      if (revision.current === request) {
        setPhase(cache.dingTalk ? undefined : 'unknown');
        setError(
          cause instanceof Error && cause.message.startsWith('dingtalk_')
            ? connectionError(cause)
            : t('settings.dingtalk.statusFailed'),
        );
      }
    } finally {
      if (cache.dingTalkRead === read) delete cache.dingTalkRead;
    }
  }, [cache, showStatus]);

  useEffect(() => {
    if (!enabled) return;
    function receiveProgress(event: Event) {
      const { identity, progress } = (
        event as CustomEvent<{ identity: string; progress: Progress }>
      ).detail;
      if (identity !== desktopIdentity()) return;
      setPhase('connecting');
      setProgress(progress);
    }
    window.addEventListener('hh-dingtalk-progress', receiveProgress);
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      revision.current++;
      window.removeEventListener('focus', refresh);
      window.removeEventListener('hh-dingtalk-progress', receiveProgress);
    };
  }, [enabled, refresh]);

  useEffect(() => {
    if (!enabled || !login || state !== 'connected') return;
    const pending = login.accounts.flatMap((a) =>
      !a.authorizationExpired && a.authorizationExpiresAt !== undefined
        ? [a.authorizationExpiresAt]
        : [],
    );
    if (!pending.length) return;
    const delay = Math.min(...pending) - Date.now();
    const timer = window.setTimeout(
      () => void refresh(),
      Math.min(Math.max(0, delay), 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [enabled, login, state, refresh]);

  async function runAction(action: Exclude<Action, 'dingtalkStatus'>, profile?: string) {
    if (activeAction.current) return;
    const request = ++revision.current;
    delete cache.dingTalkRead;
    activeAction.current = action;
    setRetryAction(undefined);
    const attemptId = crypto.randomUUID();
    installingCli.current = false;
    setProgress({ phase: 'checkingCLI', startedAt: Date.now() });
    setPhase('connecting');
    setError('');
    try {
      const status = await invoke(action, {
        profile,
        attemptId,
        onInstall(installing) {
          installingCli.current = installing;
          if (revision.current === request)
            setProgress({ phase: 'checkingCLI', startedAt: Date.now() });
        },
        onProgress(progress) {
          if (revision.current === request) setProgress(progress);
        },
      });
      if (revision.current === request) showStatus(status);
    } catch (cause) {
      if (revision.current !== request) return;
      const message = connectionError(cause, action);
      try {
        const status = await invoke('dingtalkStatus');
        if (revision.current === request) {
          showStatus(status);
          setError(message);
          if (
            action !== 'dingtalkSignOut' &&
            !(action === 'dingtalkConnect' && status.authenticated)
          )
            setRetryAction({ action, profile });
        }
      } catch {
        if (revision.current === request) {
          setPhase('unknown');
          setError(message + ' ' + t('settings.dingtalk.statusFailed'));
        }
      }
    } finally {
      activeAction.current = undefined;
    }
  }

  const statusLabel = {
    checking: t('settings.connections.checking'),
    connected: t('settings.connections.connected'),
    disconnected: t('settings.connections.disconnected'),
    connecting:
      activeAction.current === 'dingtalkSignOut' || progress?.phase === 'signingOut'
        ? t('settings.dingtalk.signingOut')
        : t('settings.connections.connecting'),
    unknown: t('settings.dingtalk.statusUnknown'),
  }[state];
  const cancelId = showingProgress ? showingProgress.cancelId : undefined;
  async function cancel() {
    if (!cancelId || cancelling === cancelId) return;
    setCancelling(cancelId);
    try {
      if (installingCli.current) {
        await desktopBridge()!.postMessage({
          method: 'dingtalkCancelInstall',
          attemptId: cancelId,
          identity: desktopIdentity(),
        });
      } else await sharedAccountRequest('cancel', undefined, cancelId);
    } catch {
      setCancelling(undefined);
      setError(t('settings.dingtalk.cancelFailed'));
    }
  }
  const feedback = (
    <>
      {showingProgress && (
        <ConnectionProgress
          label={t(phases[showingProgress.phase])}
          startedAt={showingProgress.startedAt}
          percent={showingProgress.percent}
          limit={showingProgress.limit}
          help={
            showingProgress.phase === 'authorizing'
              ? t('settings.dingtalk.authorizationHelp')
              : undefined
          }
          cancelling={Boolean(cancelId && cancelling === cancelId)}
          onCancel={cancelId ? cancel : undefined}
        />
      )}
      {error && (
        <ConnectionFailure
          message={error}
          retry={
            state === 'unknown'
              ? refresh
              : retryAction && !showingProgress
                ? () => void runAction(retryAction.action, retryAction.profile)
                : undefined
          }
        />
      )}
    </>
  );
  return {
    state,
    statusLabel,
    accounts: login?.accounts ?? [],
    cli,
    feedback,
    refresh,
    runAction,
  };
}
