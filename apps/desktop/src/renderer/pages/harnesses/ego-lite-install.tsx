import { ProgressBar } from '@heroui/react/progress-bar';
import { FeedbackToast } from '../../ui/result-toast.js';
import { desktopBridge, installedWindows, windowsRequest } from '../../host/desktop-bridge.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { t } from '../../i18n/locale.js';
import { useEffect, useRef, useState } from 'react';
import { Drawer } from '../../ui/components.js';
import { SettingsListRow } from '../settings/settings-list-row.js';
import { SettingsFormCopy } from '../settings/settings-form-row.js';
import { desktopIdentity } from '../../host/account-client.js';

type Method = 'egoLiteStatus' | 'egoLiteInstall' | 'egoLiteOpen';
type State = 'notInstalled' | 'needsSetup' | 'needsOpen' | 'ready';
type Snapshot =
  | { state: State }
  | { state: 'installing'; phase: 'downloading' | 'installing'; percent?: number | null };

export type EgoLiteStatusCache = { egoLite?: { state: State } };

async function egoLite(method: Method) {
  if (installedWindows()) {
    const response = await windowsRequest(method);
    if (response === null) throw new Error('invalid_response');
    return JSON.parse(response) as Snapshot;
  }
  return desktopBridge()!.postMessage({
    method,
    identity: desktopIdentity(),
  }) as Promise<Snapshot>;
}

const labels = {
  get egoLiteStatus() {
    return t('settings.egoLiteInstall.checking');
  },
  get egoLiteInstall() {
    return t('settings.egoLiteInstall.installing');
  },
  get egoLiteOpen() {
    return t('settings.egoLiteInstall.opening');
  },
};
const failures = {
  get egoLiteStatus() {
    return t('settings.egoLiteInstall.couldNotVerifyTheEgo');
  },
  get egoLiteInstall() {
    return t('settings.egoLiteInstall.installationDidNotCompleteTry');
  },
  get egoLiteOpen() {
    return t('settings.egoLiteInstall.couldNotOpenEgoLite');
  },
};
const actions = {
  get notInstalled() {
    return t('settings.egoLiteInstall.installEgoLite');
  },
  get needsSetup() {
    return t('settings.egoLiteInstall.openBrowserToFinishSetup');
  },
  get needsOpen() {
    return t('settings.egoLiteInstall.openBrowser');
  },
  get ready() {
    return t('settings.egoLiteInstall.openBrowser');
  },
};
const statuses = {
  get notInstalled() {
    return t('settings.egoLiteInstall.installationLeavesTheBrowserClosed');
  },
  get needsSetup() {
    return t('settings.egoLiteInstall.installedChooseSetUpLater');
  },
  get needsOpen() {
    return t('settings.egoLiteInstall.installedOpenTheBrowserTo');
  },
  ready: '',
};

export function WindowsEgoLiteNotice({
  inGeneralSettings = false,
}: {
  inGeneralSettings?: boolean;
}) {
  return (
    <div className="setup-channel-row">
      {!inGeneralSettings && <img src="./ego-lite.png" alt="" />}
      <SettingsFormCopy
        className="settings-list-copy"
        label={t('settings.egoLiteInstall.egoLiteBrowser')}
        description={t('settings.egoLiteInstall.windowsSetup')}
      />
      <a className="pill" href="https://lite.ego.app/" target="_blank" rel="noreferrer">
        {t('settings.egoLiteInstall.windowsDownload')}
      </a>
    </div>
  );
}

export function EgoLiteInstall({
  cache,
  inGeneralSettings = false,
}: {
  cache?: EgoLiteStatusCache;
  inGeneralSettings?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | undefined>(cache?.egoLite);
  const [pending, setPending] = useState<Method | undefined>(
    cache?.egoLite ? undefined : 'egoLiteStatus',
  );
  const [error, setError] = useState<{ method: Method; message: string }>();
  const busy = useRef(false);
  const revision = useRef(0);
  useEffect(() => {
    if (cache && snapshot && snapshot.state !== 'installing') cache.egoLite = snapshot;
  }, [cache, snapshot]);
  useEffect(() => {
    let active = true;
    async function refresh() {
      if (busy.current) return;
      const request = ++revision.current;
      const current = () => active && request === revision.current;
      try {
        const result = await egoLite('egoLiteStatus');
        if (current()) {
          setSnapshot(result);
          setError(undefined);
        }
      } catch {
        if (current()) setError({ method: 'egoLiteStatus', message: failures.egoLiteStatus });
      } finally {
        if (current()) setPending(undefined);
      }
    }
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, []);

  const installing = pending === 'egoLiteInstall' || snapshot?.state === 'installing';
  useEffect(() => {
    if (!installing) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refreshProgress() {
      const request = revision.current;
      try {
        const result = await egoLite('egoLiteStatus');
        if (
          active &&
          request === revision.current &&
          (!busy.current || result.state === 'installing')
        )
          setSnapshot((current) =>
            current?.state === 'installing' &&
            result.state === 'installing' &&
            current.phase === result.phase &&
            current.percent === result.percent
              ? current
              : result,
          );
      } catch {
        // The install action reports failures. A missed progress snapshot can be retried.
      }
      if (active) timer = setTimeout(() => void refreshProgress(), 300);
    }
    void refreshProgress();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [installing]);

  const state = snapshot?.state === 'installing' ? undefined : snapshot?.state;
  const action =
    state === undefined
      ? 'egoLiteStatus'
      : state === 'notInstalled'
        ? 'egoLiteInstall'
        : 'egoLiteOpen';
  async function run() {
    if (pending || installing || busy.current) return;
    busy.current = true;
    revision.current++;
    setPending(action);
    setError(undefined);
    try {
      setSnapshot(await egoLite(action));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'ego_not_installed') setSnapshot({ state: 'notInstalled' });
      setError({
        method: action,
        message:
          code === 'ego_signature_failed'
            ? t('settings.egoLiteInstall.couldNotVerifyTheEgo2')
            : failures[action],
      });
    } finally {
      revision.current++;
      setSnapshot((current) =>
        current?.state === 'installing' ? { state: 'notInstalled' } : current,
      );
      busy.current = false;
      setPending(undefined);
    }
  }
  const progress = snapshot?.state === 'installing' ? snapshot : undefined;
  const phase = progress?.phase ?? 'downloading';
  const percent = progress?.percent;
  const stage =
    phase === 'downloading'
      ? t('settings.egoLiteInstall.downloading')
      : t('settings.egoLiteInstall.installing');
  const status =
    pending === 'egoLiteOpen' && state === 'needsSetup'
      ? t('settings.egoLiteInstall.selectOpenIfMacosAsks')
      : state && !installing
        ? installedWindows() && state === 'notInstalled'
          ? t('settings.egoLiteInstall.windowsInstallNote')
          : installedWindows() && state === 'needsOpen'
            ? t('settings.egoLiteInstall.windowsSetup')
            : statuses[state]
        : '';
  const name = t('settings.egoLiteInstall.egoLiteBrowser');
  const description = t('settings.egoLiteInstall.letHhBrowseFindInformation');
  const actionNeeded = error && (error.method !== 'egoLiteStatus' || !state);
  const ready = state === 'ready' && !pending && !actionNeeded;
  const stateLabels = {
    notInstalled: t('settings.harnessSettings.notInstalled'),
    needsSetup: t('settings.egoLiteInstall.setupRequired'),
    needsOpen: installedWindows()
      ? t('settings.egoLiteInstall.installed')
      : t('settings.egoLiteInstall.openRequired'),
    ready: t('settings.egoLiteInstall.available'),
  };
  const statusText = actionNeeded
    ? t('settings.harnessSettings.actionNeeded')
    : installing
      ? stage
      : pending
        ? labels[pending]
        : state
          ? stateLabels[state]
          : t('settings.harnessSettings.unknown');
  return (
    <>
      <SettingsListRow
        name={name}
        logo={inGeneralSettings ? null : './ego-lite.png'}
        description={description}
        status={statusText}
        hideChevron={inGeneralSettings && state === 'notInstalled'}
        action={
          state === 'notInstalled' &&
          !installing && (
            <button
              className="channel-connect"
              disabled={Boolean(pending)}
              onClick={() => {
                setOpen(true);
                void run();
              }}
            >
              {t('settings.egoLiteInstall.install')}
            </button>
          )
        }
        ready={ready}
        onOpen={() => setOpen(true)}
      />
      <OverlayPresence>
        {open && (
          <Drawer className="channel-drawer" title={name} onClose={() => setOpen(false)}>
            <div className="channel-detail-scroll">
              {installing ? (
                <ProgressBar
                  className="ego-lite-progress"
                  size="sm"
                  aria-label={
                    phase === 'installing'
                      ? t('settings.egoLiteInstall.installationProgress')
                      : t('settings.egoLiteInstall.downloadProgress')
                  }
                  isIndeterminate={percent == null}
                  value={percent ?? 0}
                >
                  <div className="ego-lite-progress-label">
                    <span>{stage}</span>
                    {percent != null && (
                      <>
                        <span aria-hidden="true">·</span>
                        <ProgressBar.Output />
                      </>
                    )}
                  </div>
                  <ProgressBar.Track>
                    <ProgressBar.Fill />
                  </ProgressBar.Track>
                </ProgressBar>
              ) : (
                <p className={'settings-list-status' + (ready ? ' ready' : '')} role="status">
                  {statusText}
                </p>
              )}
              <p className="channel-description">{description}</p>
              {status && <p className="channel-description">{status}</p>}
              {error && <FeedbackToast tone="danger">{error.message}</FeedbackToast>}
            </div>
            {!pending && !installing && (
              <footer className="channel-detail-footer">
                <button type="button" className="ego-lite-action" onClick={() => void run()}>
                  {state ? actions[state] : t('settings.egoLiteInstall.checkAgain')}
                </button>
              </footer>
            )}
          </Drawer>
        )}
      </OverlayPresence>
    </>
  );
}
