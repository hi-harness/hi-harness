import { desktopBridge } from './desktop-bridge.js';
import { t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useState } from 'react';
import { desktopIdentity } from './account-client.js';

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
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  async function toggle(next: boolean) {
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
    setBusy('archive');
    setError('');
    setNote('');
    setArchiveCount(undefined);
    try {
      if (confirm) {
        const result = await call<{ archived: number; unconfirmed: number }>('confirmCodexArchive');
        setNote(
          result.unconfirmed
            ? t('settings.codexIsolation.archivedAnotherRemainUnconfirmedCheck', {
                archived: result.archived,
                unconfirmed: result.unconfirmed,
              })
            : t('settings.codexIsolation.archivedCodexMayStillShow', { archived: result.archived }),
        );
      } else {
        const { count } = await call<{ count: number }>('previewCodexArchive');
        if (count) setArchiveCount(count);
        else setNote(t('settings.codexIsolation.noOldHhSessionsAre'));
      }
    } catch {
      setError(t('settings.codexIsolation.theResultIsUnconfirmedCheck'));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <section
      className="model-settings-row codex-isolation-entry"
      aria-label={t('settings.codexIsolation.codexDirectoryIsolation')}
    >
      <div className="codex-isolation-heading">
        <div>
          <strong>{t('settings.codexIsolation.codexDirectoryIsolation')}</strong>
          <p>
            <small>{t('settings.codexIsolation.newHhSessionsUseA')}</small>
          </p>
        </div>
        <label className="toggle">
          <input
            type="checkbox"
            role="switch"
            aria-label={t('settings.codexIsolation.codexDirectoryIsolation')}
            checked={isolated}
            disabled={Boolean(busy)}
            onChange={(event) => void toggle(event.target.checked)}
          />
          <span />
        </label>
      </div>
      {isolated && archiveAvailable && (
        <div className="codex-isolation-archive">
          {archiveCount === undefined ? (
            <button
              type="button"
              className="pill"
              disabled={Boolean(busy)}
              onClick={() => void archiveOldChats(false)}
            >
              {busy === 'archive' ? (
                <LoadingLabel>{t('settings.codexIsolation.working')}</LoadingLabel>
              ) : (
                t('settings.codexIsolation.hideOldHhSessionsIn')
              )}
            </button>
          ) : (
            <>
              <small role="status">
                {t('settings.codexIsolation.foundSessions', { count: archiveCount })}
              </small>
              <div className="model-settings-actions">
                <button type="button" className="pill" onClick={() => void archiveOldChats(true)}>
                  {t('settings.codexIsolation.confirmArchive')}
                </button>
                <button type="button" className="pill" onClick={() => setArchiveCount(undefined)}>
                  {t('settings.codexIsolation.cancel')}
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {busy === 'switch' && (
        <p role="status">{t('settings.codexIsolation.switchingSessionDirectory')}</p>
      )}
      {note && <p role="status">{note}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
