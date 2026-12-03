import { FeedbackToast } from '../../ui/result-toast.js';
import { useId, useState } from 'react';
import { Icon } from '../../ui/components.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel, LoadingSpinner } from '../../ui/loading.js';
import { useDesktopUpdate } from './desktop-update.js';
import { SettingsFormLabel, SettingsFormRow } from './settings-form-row.js';
import { UiSwitch } from '../../ui/ui-switch.js';

declare const __HH_BUILD_INFO__: {
  version: string;
  branch: string;
  revision: string;
  builtAt: string;
};

export function AutoDownloadUpdateSetting() {
  const labelId = useId();
  const { update, actionPending, statusLoading, statusFailed, autoDownloadError, act } =
    useDesktopUpdate();
  const enabled = update?.autoDownloadEnabled;

  return (
    <SettingsFormRow
      label={t('settings.version.autoDownload')}
      labelId={labelId}
      action={
        typeof enabled === 'boolean' ? (
          <UiSwitch
            as="input"
            aria-labelledby={labelId}
            checked={enabled}
            disabled={actionPending}
            onChange={(event) => void act('desktopSetAutoDownload', event.target.checked)}
          />
        ) : (
          <small className="muted" role="status">
            {statusFailed && !statusLoading ? (
              <FeedbackToast tone="danger">{t('settings.version.statusFailed')}</FeedbackToast>
            ) : statusLoading ? (
              <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
            ) : (
              t('settings.version.autoDownloadUnavailable')
            )}
          </small>
        )
      }
    >
      {autoDownloadError && <FeedbackToast tone="danger">{autoDownloadError}</FeedbackToast>}
    </SettingsFormRow>
  );
}

export function BuildInfo() {
  const info = __HH_BUILD_INFO__;
  const notesId = useId();
  const [notesOpen, setNotesOpen] = useState(false);
  const { update, available, checking, busy, progress, phaseLabel, error, act } =
    useDesktopUpdate();
  const result = update?.result;
  const showNotes = available || result?.state === 'up_to_date';
  const notes =
    result && (available || result.latestVersion === result.currentVersion)
      ? result.notes
      : undefined;
  const checkedAt = update?.checkedAt ? new Date(update.checkedAt) : undefined;
  const status =
    phaseLabel ??
    (checking
      ? t('settings.version.checkingUpdate')
      : available
        ? update?.downloaded
          ? t('settings.version.downloaded', { version: update.result?.latestVersion ?? '' })
          : t('settings.version.available', { version: update?.result?.latestVersion ?? '' })
        : update?.error
          ? t('settings.version.checkFailed')
          : update?.result
            ? {
                update_available: '',
                up_to_date: t('settings.version.upToDate'),
                no_release: t('settings.version.noRelease'),
                manual_install: t('settings.version.separateInstaller'),
                test_build: t('settings.version.separateInstaller'),
                production_preview: t('settings.version.separateInstaller'),
              }[update.result.state]
            : t('settings.version.unchecked'));
  return (
    <section className="desktop-build-info" aria-label={t('settings.version.info')}>
      <details className="build-details">
        <summary>
          <SettingsFormLabel>{t('settings.version.heading')}</SettingsFormLabel>
          <span className="version-number">{update?.packageVersion || info.version}</span>
          <Icon name="chevron" />
        </summary>
        <dl>
          <div>
            <dt>{t('settings.version.builtAt')}</dt>
            <dd>
              <time dateTime={info.builtAt} data-ui-tooltip={t('settings.version.builtAt')}>
                {new Date(info.builtAt).toLocaleString(desktopLanguage(), { hourCycle: 'h23' })}
              </time>
            </dd>
          </div>
          <div>
            <dt>{t('settings.version.branch')}</dt>
            <dd>
              <span data-ui-tooltip={info.branch}>{info.branch}</span>
              <code data-ui-tooltip={info.revision}>{info.revision.slice(0, 7)}</code>
            </dd>
          </div>
        </dl>
        {update?.supported && (
          <div className="desktop-update">
            <div className="desktop-update-heading">
              <div className="desktop-update-status" aria-live="polite">
                <strong>
                  {phaseLabel && progress === undefined && <LoadingSpinner />}
                  {status}
                </strong>
                {available && update.error && (
                  <span className="muted">{t('settings.version.checkFailed')}</span>
                )}
              </div>
              <div className="desktop-update-actions">
                <button
                  type="button"
                  className="pill"
                  disabled={busy}
                  onClick={() => void act('desktopCheckUpdates')}
                >
                  {checking ? (
                    <LoadingLabel>{t('settings.version.checking')}</LoadingLabel>
                  ) : (
                    t('settings.version.check')
                  )}
                </button>
                {available && !update.downloaded && !update.canInstall && (
                  <button
                    type="button"
                    className="pill"
                    disabled={busy}
                    onClick={() => void act('desktopDownloadUpdate')}
                  >
                    {t(
                      update.manualWindows
                        ? 'settings.version.windowsManual'
                        : 'settings.version.download',
                    )}
                  </button>
                )}
                {available && update.canInstall && (
                  <button
                    type="button"
                    className="pill primary"
                    disabled={busy}
                    onClick={() => void act('desktopInstallUpdate')}
                  >
                    {update.downloaded
                      ? t(
                          update.autoDownloadEnabled === undefined
                            ? 'settings.version.install'
                            : 'settings.version.update',
                        )
                      : t('settings.version.downloadInstall')}
                  </button>
                )}
                {available && update.downloaded && (!update.canInstall || update.updateError) && (
                  <button
                    type="button"
                    className="pill"
                    disabled={busy}
                    onClick={() => void act('desktopOpenUpdatePackage')}
                  >
                    {t('settings.version.openInstaller')}
                  </button>
                )}
              </div>
            </div>
            {progress !== undefined && (
              <div className="desktop-update-progress">
                <progress aria-label={t('settings.version.progress')} max={100} value={progress} />
                <span>
                  {new Intl.NumberFormat(desktopLanguage(), {
                    style: 'percent',
                    maximumFractionDigits: 1,
                  }).format(progress / 100)}
                </span>
              </div>
            )}
            {update.updateError && (
              <FeedbackToast tone="danger">{update.updateError}</FeedbackToast>
            )}
            {(showNotes || checkedAt) && (
              <div className="desktop-update-options">
                {showNotes && (
                  <button
                    type="button"
                    className="desktop-update-notes"
                    aria-expanded={notesOpen}
                    aria-controls={notesId}
                    onClick={() => setNotesOpen((open) => !open)}
                  >
                    {t('settings.version.notes')}
                    <Icon name="chevron" />
                  </button>
                )}
                {checkedAt && (
                  <span className="muted">
                    {t('settings.version.lastChecked')}{' '}
                    <time
                      dateTime={update.checkedAt ?? undefined}
                      data-ui-tooltip={checkedAt.toLocaleString(desktopLanguage())}
                    >
                      {checkedAt.toLocaleTimeString(desktopLanguage(), {
                        hour: '2-digit',
                        minute: '2-digit',
                        hourCycle: 'h23',
                      })}
                    </time>
                  </span>
                )}
              </div>
            )}
            {showNotes && (
              <p className="desktop-update-notes-body" id={notesId} hidden={!notesOpen}>
                {notes?.trim() ? notes : t('settings.version.noNotes')}
              </p>
            )}
          </div>
        )}
        {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      </details>
    </section>
  );
}
