import { FeedbackToast, useResultToast } from '../../ui/result-toast.js';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useRef, useState } from 'react';
import { desktopIdentity } from '../../host/account-client.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { SettingsFormLabel } from '../settings/settings-form-row.js';

function call<T>(method: string, fields?: { enabled: boolean }): Promise<T> {
  const bridge = desktopBridge();
  if (!bridge) return Promise.reject(new Error('unavailable'));
  return bridge.postMessage({ method, identity: desktopIdentity(), ...fields }) as Promise<T>;
}

export function CodexIsolationSettings({
  enabled,
  archiveAvailable,
}: {
  enabled: boolean;
  archiveAvailable: boolean;
}) {
  const [isolated, setIsolated] = useState(enabled);
  const [busy, setBusy] = useState<'switch' | 'archive'>();
  const [archiveCount, setArchiveCount] = useState<number>();
  const { showToast, dismissToast, toast } = useResultToast();
  const archiveAction = useRef<HTMLButtonElement>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  async function toggle(next: boolean) {
    dismissToast();
    setBusy('switch');
    setError('');
    setNote('');
    setArchiveCount(undefined);
    try {
      await call('setCodexIsolation', { enabled: next });
      setIsolated(next);
    } catch (failure) {
      if (String(failure).includes('codex_isolation_restart_failed')) {
        setIsolated(next);
        setError(t('settings.codexIsolation.isolationSettingsWereSavedReopen'));
      } else {
        const status = await call<{ codexIsolation?: boolean }>('installedStatus').catch(
          () => null,
        );
        if (typeof status?.codexIsolation === 'boolean') setIsolated(status.codexIsolation);
        setError(t('settings.codexIsolation.theChangeIsUnconfirmedReopen'));
      }
    } finally {
      setBusy(undefined);
    }
  }

  async function archiveOldChats(confirm: boolean) {
    dismissToast();
    setBusy('archive');
    setError('');
    setNote('');
    setArchiveCount(undefined);
    try {
      if (confirm) {
        const result = await call<{ archived: number; unconfirmed: number }>('confirmCodexArchive');
        if (result.unconfirmed) {
          setNote(t('settings.codexIsolation.archivedAnotherRemainUnconfirmedCheck', result));
        } else {
          showToast(t('settings.codexIsolation.archived', { archived: result.archived }));
        }
      } else {
        const { count } = await call<{ count: number }>('previewCodexArchive');
        if (count) setArchiveCount(count);
        else showToast(t('settings.codexIsolation.noOldHhSessionsAre'));
      }
    } catch {
      setError(t('settings.codexIsolation.theResultIsUnconfirmedCheck'));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <section
      className="settings-group codex-isolation-entry"
      aria-label={t('settings.codexIsolation.codexDirectoryIsolation')}
    >
      <div className="codex-isolation-heading">
        <div>
          <SettingsFormLabel as="strong">
            {t('settings.codexIsolation.codexDirectoryIsolation')}
          </SettingsFormLabel>
          <p>
            <small>{t('settings.codexIsolation.newHhSessionsUseA')}</small>
          </p>
        </div>
        <UiSwitch
          as="input"
          role="switch"
          aria-label={t('settings.codexIsolation.codexDirectoryIsolation')}
          checked={isolated}
          disabled={Boolean(busy)}
          onChange={(event) => void toggle(event.target.checked)}
        />
      </div>
      {isolated && archiveAvailable && (
        <div className="codex-isolation-archive">
          <span>{t('settings.codexIsolation.oldSessions')}</span>
          <div className="model-settings-actions">
            <button
              ref={archiveAction}
              type="button"
              className={archiveCount === undefined ? 'runtime-settings-action' : 'pill'}
              aria-label={
                archiveCount === undefined
                  ? t('settings.codexIsolation.hideOldHhSessionsIn')
                  : undefined
              }
              aria-disabled={Boolean(busy)}
              onClick={() => {
                if (!busy) void archiveOldChats(archiveCount !== undefined);
              }}
            >
              {busy === 'archive' ? (
                <LoadingLabel>{t('settings.codexIsolation.working')}</LoadingLabel>
              ) : (
                t(
                  archiveCount === undefined
                    ? 'settings.codexIsolation.archiveAction'
                    : 'settings.codexIsolation.confirmArchive',
                )
              )}
            </button>
            {archiveCount !== undefined && (
              <button
                type="button"
                className="pill"
                onClick={() => {
                  setArchiveCount(undefined);
                  archiveAction.current?.focus();
                }}
              >
                {t('settings.codexIsolation.cancel')}
              </button>
            )}
          </div>
          {archiveCount !== undefined && (
            <small className="codex-archive-count" role="status">
              {t('settings.codexIsolation.foundSessions', { count: archiveCount })}
            </small>
          )}
        </div>
      )}
      {busy === 'switch' && (
        <p role="status">{t('settings.codexIsolation.switchingSessionDirectory')}</p>
      )}
      {toast}
      {note && <FeedbackToast tone="danger">{note}</FeedbackToast>}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </section>
  );
}
