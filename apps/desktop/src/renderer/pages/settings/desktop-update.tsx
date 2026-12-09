import { desktopBridge, installedWindows, windowsRequest } from '../../host/desktop-bridge.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import type { MessageKey } from '../../i18n/locale-messages.js';
import { LoadingLabel, LoadingSpinner } from '../../ui/loading.js';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { desktopIdentity } from '../../host/account-client.js';
import { Icon } from '../../ui/components.js';
import { UiTooltip } from '../../ui/ui-tooltip.js';
import { ReleaseNotes } from './release-notes.js';

type DesktopUpdateStatus = {
  supported: boolean;
  manualWindows?: boolean;
  provider?: 'github';
  packageVersion?: string;
  checking?: boolean;
  busy?: boolean;
  canInstall?: boolean;
  autoDownloadEnabled?: boolean;
  downloaded?: boolean;
  phase?: 'downloading' | 'verifying' | 'preparing';
  downloadPercent?: number;
  // Display text localized by the native updater using the same desktop preference.
  updateError?: string;
  error?: string;
  checkedAt?: string | null;
  result?: {
    state:
      | 'update_available'
      | 'up_to_date'
      | 'no_release'
      | 'no_compatible_asset'
      | 'test_build'
      | 'production_preview'
      | 'manual_install';
    currentVersion: string;
    latestVersion?: string;
    notes?: string;
  } | null;
};

type UpdateAction =
  | 'desktopCheckUpdates'
  | 'desktopSetAutoDownload'
  | 'desktopDownloadUpdate'
  | 'desktopInstallUpdate'
  | 'desktopOpenUpdatePackage';

const actionErrors: Record<UpdateAction, MessageKey> = {
  desktopCheckUpdates: 'settings.version.checkFailed',
  desktopSetAutoDownload: 'settings.version.autoDownloadSaveFailed',
  desktopDownloadUpdate: 'settings.version.downloadFailed',
  desktopInstallUpdate: 'settings.version.installFailed',
  desktopOpenUpdatePackage: 'settings.version.openFailed',
};

const windowsUpdateBridge = {
  async postMessage({ method }: { method: string }) {
    const action = {
      desktopDownloadUpdate: 'windowsDownloadUpdate',
      desktopOpenUpdatePackage: 'windowsOpenUpdate',
      desktopUpdateStatus: 'windowsUpdateStatus',
      desktopCheckUpdates: 'windowsCheckUpdates',
    }[method] as
      | 'windowsDownloadUpdate'
      | 'windowsOpenUpdate'
      | 'windowsUpdateStatus'
      | 'windowsCheckUpdates'
      | undefined;
    if (!action) throw new Error('unavailable');
    const value = await windowsRequest(action);
    return value === null ? undefined : (JSON.parse(value) as DesktopUpdateStatus);
  },
};

function useNativeDesktopUpdate() {
  const native = desktopBridge() ?? (installedWindows() ? windowsUpdateBridge : undefined);
  const [update, setUpdate] = useState<DesktopUpdateStatus>();
  const pendingAction = useRef<UpdateAction>(undefined);
  const [pending, setPending] = useState<UpdateAction>();
  const [failed, setFailed] = useState<UpdateAction | 'status'>();
  useEffect(() => {
    if (!native) return;
    let awaitingSnapshot = true;
    const onStatus = (event: Event) => {
      awaitingSnapshot = false;
      setUpdate((event as CustomEvent<DesktopUpdateStatus>).detail);
      setFailed((previous) => (previous === 'desktopSetAutoDownload' ? previous : undefined));
    };
    window.addEventListener('hh-update-status', onStatus);
    void native.postMessage({ method: 'desktopUpdateStatus', identity: desktopIdentity() }).then(
      (value) => {
        if (!awaitingSnapshot) return;
        const status = value as DesktopUpdateStatus | null;
        if (typeof status?.supported === 'boolean') setUpdate(status);
        else setFailed('status');
      },
      () => {
        if (awaitingSnapshot) setFailed('status');
      },
    );
    return () => {
      awaitingSnapshot = false;
      window.removeEventListener('hh-update-status', onStatus);
    };
  }, [native]);

  async function act(method: UpdateAction, enabled?: boolean) {
    if (!native || pendingAction.current) return;
    if (method === 'desktopSetAutoDownload' && typeof update?.autoDownloadEnabled !== 'boolean')
      return;
    if (method !== 'desktopSetAutoDownload' && (update?.busy || update?.checking)) return;
    pendingAction.current = method;
    setPending(method);
    setFailed(undefined);
    try {
      const result = await native.postMessage({
        method,
        identity: desktopIdentity(),
        ...(enabled !== undefined && { enabled }),
      });
      if (method === 'desktopSetAutoDownload') {
        const preference = (result as DesktopUpdateStatus | null)?.autoDownloadEnabled;
        if (typeof preference === 'boolean') {
          setUpdate((previous) => previous && { ...previous, autoDownloadEnabled: preference });
        }
      } else if (native === windowsUpdateBridge && result) {
        setUpdate(result as DesktopUpdateStatus);
      }
    } catch {
      if (native === windowsUpdateBridge) {
        const status = await windowsUpdateBridge
          .postMessage({ method: 'desktopUpdateStatus' })
          .catch(() => undefined);
        if (status?.provider === 'github') setUpdate(status);
        else if (method === 'desktopCheckUpdates') {
          setUpdate(
            (previous) =>
              previous && { ...previous, result: null, checkedAt: null, error: 'check_failed' },
          );
        }
      }
      setFailed(method);
    } finally {
      pendingAction.current = undefined;
      setPending(undefined);
    }
  }

  const initialWindowsCheck = useRef(false);
  useEffect(() => {
    if (
      native !== windowsUpdateBridge ||
      update?.provider !== 'github' ||
      initialWindowsCheck.current
    )
      return;
    initialWindowsCheck.current = true;
    if (!update.checkedAt) void act('desktopCheckUpdates');
  }, [native, update, act]);

  const available = update?.result?.state === 'update_available';
  const checking = pending === 'desktopCheckUpdates' || Boolean(update?.checking);
  const busy = Boolean(pending || update?.busy || checking);
  const statusFailed = failed === 'status';
  const error = statusFailed
    ? t('settings.version.statusFailed')
    : failed
      ? t(actionErrors[failed])
      : '';
  const progress = update?.phase === 'downloading' ? (update.downloadPercent ?? 0) : undefined;
  const phaseLabel =
    update?.phase === 'verifying'
      ? t('settings.version.verify')
      : update?.phase === 'preparing'
        ? t('settings.version.restart')
        : progress !== undefined
          ? t('settings.version.downloading')
          : pending && pending !== 'desktopSetAutoDownload' && !checking
            ? t('settings.version.prepare')
            : undefined;
  return {
    update,
    available,
    checking,
    busy,
    actionPending: pending !== undefined,
    progress,
    phaseLabel,
    autoDownloadError: failed === 'desktopSetAutoDownload' ? error : '',
    error: failed === 'desktopSetAutoDownload' ? '' : error,
    act,
  };
}

const DesktopUpdateContext = createContext<ReturnType<typeof useNativeDesktopUpdate> | null>(null);

export function DesktopUpdateProvider({ children }: { children: ReactNode }) {
  const status = useNativeDesktopUpdate();
  return <DesktopUpdateContext.Provider value={status}>{children}</DesktopUpdateContext.Provider>;
}

export function useDesktopUpdate() {
  const status = useContext(DesktopUpdateContext);
  if (!status) throw new Error('DesktopUpdateProvider is required');
  return status;
}

export function DesktopUpdateButton() {
  const { update, available, busy, checking, progress, phaseLabel, error, act } =
    useDesktopUpdate();
  const tooltipId = useId();
  if (!available || !update?.supported) return null;

  const title = `hi harness ${update.result!.latestVersion}`;
  const label = update.downloaded
    ? t(update.canInstall ? 'settings.version.update' : 'settings.version.openInstaller')
    : t(
        update.canInstall
          ? 'settings.version.downloadInstall'
          : update.manualWindows
            ? 'settings.version.windowsManual'
            : 'settings.version.downloadNow',
      );
  const action = update.canInstall
    ? 'desktopInstallUpdate'
    : update.downloaded
      ? 'desktopOpenUpdatePackage'
      : 'desktopDownloadUpdate';
  const phase =
    progress !== undefined
      ? t('settings.version.progressText', {
          percent: new Intl.NumberFormat(desktopLanguage(), {
            style: 'percent',
            maximumFractionDigits: 1,
          }).format(progress / 100),
        })
      : phaseLabel;

  return (
    <div className="rail-update">
      <button
        type="button"
        className="rail-update-button"
        aria-label={phase ?? `${title} · ${label}`}
        aria-describedby={tooltipId}
        aria-disabled={busy}
        onClick={() => void act(action)}
      >
        {progress !== undefined ? (
          <span
            className="rail-update-ring"
            style={{ background: `conic-gradient(currentColor ${progress}%, #ffffff45 0)` }}
            aria-hidden="true"
          />
        ) : busy && !checking ? (
          <LoadingSpinner />
        ) : (
          <Icon name="import" />
        )}
      </button>
      <div className="rail-update-tooltip" id={tooltipId} role="tooltip">
        <UiTooltip as="div" className="rail-update-card" wrap>
          {phase ? (
            <strong>{phase}</strong>
          ) : (
            <>
              <strong>{title}</strong>
              {update.result?.notes?.trim() && <ReleaseNotes text={update.result.notes} preview />}
              <small>
                {checking ? (
                  <LoadingLabel>{t('settings.version.checkingUpdate')}</LoadingLabel>
                ) : (
                  label
                )}
              </small>
              {(update.updateError || error) && <small>{update.updateError || error}</small>}
            </>
          )}
        </UiTooltip>
      </div>
    </div>
  );
}
