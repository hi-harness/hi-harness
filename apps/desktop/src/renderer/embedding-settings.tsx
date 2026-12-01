import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  DesktopEmbeddingChange,
  DesktopEmbeddingMode,
  DesktopEmbeddingStatus,
} from '@hh/contracts';
import { installedWindows, windowsRequest } from './desktop-bridge.js';
import { desktopIdentity } from './account-client.js';
import { memoryClient } from './chat-client.js';
import { t } from './locale.js';
import { UiSelect } from './ui-select.js';

const mib = (bytes: number) => (bytes / 1048576).toFixed(1);

export function EmbeddingSettings({ children }: { children?: ReactNode }) {
  const [status, setStatus] = useState<DesktopEmbeddingStatus>();
  const [editingCustom, setEditingCustom] = useState<boolean>();
  const [choosing, setChoosing] = useState<DesktopEmbeddingMode>();
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [error, setError] = useState('');
  const downloading = status?.download?.state === 'downloading';
  const activatingInBackground = status?.backgroundActivation === true;
  const polling = downloading || activatingInBackground;

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      void memoryClient.embeddingSettings().then(
        (value) => {
          if (mounted) setStatus(value);
        },
        () => {
          if (mounted && !polling) setError(t('settings.embedding.loadError'));
        },
      );
    };
    const host = window.chrome?.webview;
    const onReady = (event: Event) => {
      if ((event as MessageEvent).data?.embeddingReady) refresh();
    };
    host?.addEventListener('message', onReady);
    refresh();
    const timer = polling ? window.setInterval(refresh, 1000) : undefined;
    return () => {
      host?.removeEventListener('message', onReady);
      mounted = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [polling]);

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      void memoryClient.status().then(
        (value) => {
          if (mounted) setRebuilding(value.embedding.state === 'rebuilding');
        },
        () => {},
      );
    };
    refresh();
    const timer = rebuilding ? window.setInterval(refresh, 2000) : undefined;
    return () => {
      mounted = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [rebuilding, status?.active]);

  async function apply() {
    try {
      if (installedWindows()) {
        const identity = desktopIdentity();
        if (!identity) throw new Error('identity_changed');
        await windowsRequest('applyEmbeddingSettings', identity);
        return;
      }
      const bridge = window.webkit?.messageHandlers?.hh;
      if (!bridge) throw new Error('unavailable');
      await bridge.postMessage({ method: 'applyEmbeddingSettings', identity: desktopIdentity() });
    } catch {
      setError(t('settings.embedding.restartError'));
    }
  }

  async function update(change: DesktopEmbeddingChange, activate = false) {
    setBusy(true);
    setError('');
    if (change.mode === 'local' || change.mode === 'account') setChoosing(change.mode);
    if (change.mode === 'select-custom') setChoosing('custom');
    try {
      const updated = await memoryClient.setEmbeddingSettings(change);
      setStatus(updated);
      if (change.mode === 'validate-custom') setVerified(true);
      if (activate) {
        setEditingCustom(false);
        if (updated.restartRequired) await apply();
      }
    } catch {
      setError(
        t(
          change.mode === 'account'
            ? 'settings.embedding.accountError'
            : 'settings.embedding.saveError',
        ),
      );
    } finally {
      setChoosing(undefined);
      setBusy(false);
    }
  }

  function choose(value: string) {
    setError('');
    setVerified(false);
    setEditingCustom(value === 'custom');
    switch (value) {
      case 'account':
        void update({ mode: 'account', consent: true }, true);
        break;
      case 'custom':
        void update({ mode: 'select-custom' });
        break;
      case 'local':
        void update({ mode: 'local' });
        break;
      case 'keyword':
      case 'configured':
        void update({ mode: value }, true);
        break;
    }
  }

  const enabledModes = status
    ? ([
        ...(status.accountAvailable ? ['account' as const] : []),
        'local',
        'custom',
        'keyword',
        ...(status.configuredAvailable ? ['configured' as const] : []),
      ] as DesktopEmbeddingMode[])
    : [];
  const choices = status
    ? [...new Set([status.selected, ...enabledModes])].map((mode) => ({
        value: mode,
        label: t(`settings.embedding.mode.${mode}`),
        detail:
          mode === 'local' && status.localAvailable && !status.localReady
            ? t('settings.embedding.localDownloadDetail', { size: mib(status.localDownloadBytes) })
            : t(`settings.embedding.detail.${mode}`),
      }))
    : [];
  const activeDetail =
    status?.active === 'account' && status.activeModel
      ? t('settings.embedding.activeOnline', { model: status.activeModel })
      : status?.active === 'custom' && status.activeModel && status.activeEndpoint
        ? t('settings.embedding.activeCustom', {
            model: status.activeModel,
            host: new URL(status.activeEndpoint).host,
          })
        : status && t(`settings.embedding.detail.${status.active}`);
  const selection = choosing ?? status?.selected;
  const detail =
    status && selection !== status.active
      ? t('settings.embedding.stillUsing', { mode: t(`settings.embedding.mode.${status.active}`) })
      : activeDetail;
  const showCustom = selection === 'custom' && (editingCustom ?? status?.active !== 'custom');
  const accountIssue = selection === 'account' && !choosing ? status?.accountCheck : undefined;
  const downloadedBytes = status?.download?.bytes ?? 0;
  const checkingLocal = downloading && downloadedBytes >= (status?.localDownloadBytes ?? Infinity);

  return (
    <section className="memory-settings" aria-label={t('settings.embedding.title')}>
      <h2>{t('settings.embedding.title')}</h2>
      {children}
      {status && (
        <>
          <div className="memory-settings-row">
            <UiSelect
              label={t('settings.embedding.retrievalMode')}
              {...(detail ? { fieldDescription: detail } : {})}
              value={selection ?? status.selected}
              options={choices}
              selectFromMenuOnly
              disabled={busy || status.active === 'disabled'}
              onChange={choose}
            />
          </div>
          {selection === 'custom' && !showCustom && !status.restartRequired && (
            <div className="memory-settings-actions">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setEditingCustom(true)}
              >
                {t('settings.embedding.editCustom')}
              </button>
            </div>
          )}

          {downloading && (
            <div className="embedding-download-row">
              <div className="embedding-download-info">
                <div className="embedding-download-meter-label">
                  <span role="status">
                    {t(
                      checkingLocal
                        ? 'settings.embedding.checkingLocal'
                        : 'settings.embedding.downloadingLocal',
                    )}
                  </span>
                  <span>
                    {mib(downloadedBytes)} / {mib(status.localDownloadBytes)} MiB
                  </span>
                </div>
                <progress
                  aria-label={t('settings.embedding.downloadProgress')}
                  max={status.localDownloadBytes}
                  value={Math.min(downloadedBytes, status.localDownloadBytes)}
                />
              </div>
              <button
                type="button"
                className="embedding-download-cancel"
                disabled={busy || checkingLocal}
                onClick={() => void update({ mode: 'cancel' })}
              >
                {t('settings.embedding.cancelDownload')}
              </button>
            </div>
          )}
          {activatingInBackground && (
            <p className="memory-settings-hint" role="status">
              {t('settings.embedding.activatingLocal')}
            </p>
          )}
          {selection === 'local' &&
            !downloading &&
            !activatingInBackground &&
            status.active !== 'local' && (
              <div className="embedding-download-row">
                <p className="memory-settings-hint" role="status">
                  {t(
                    !status.localAvailable
                      ? 'settings.embedding.localUnsupported'
                      : status.download?.state === 'failed' ||
                          status.download?.state === 'cancelled'
                        ? `settings.embedding.download.${status.download.state}`
                        : 'settings.embedding.localWaiting',
                  )}
                </p>
                {status.localAvailable && choosing !== 'local' && (
                  <button
                    type="button"
                    className="embedding-download-button"
                    disabled={busy}
                    onClick={() => void update({ mode: 'local' })}
                  >
                    {t('settings.embedding.retryLocal')}
                  </button>
                )}
              </div>
            )}

          {accountIssue && (
            <div className="embedding-download-row">
              <p className="form-error" role="status">
                {t(
                  accountIssue === 'quota'
                    ? 'settings.embedding.accountQuota'
                    : 'settings.embedding.accountError',
                )}
              </p>
              <button
                type="button"
                className="embedding-download-button"
                disabled={busy}
                onClick={() => void update({ mode: 'account', consent: true }, true)}
              >
                {t('settings.embedding.retryAccount')}
              </button>
            </div>
          )}

          {showCustom && (
            <form
              className="memory-settings-direct"
              onChange={() => setVerified(false)}
              onSubmit={(event) => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                const apiKey = String(data.get('apiKey') ?? '').trim();
                void update(
                  {
                    mode: verified ? 'custom' : 'validate-custom',
                    consent: true,
                    endpoint: String(data.get('endpoint')).trim(),
                    model: String(data.get('model')).trim(),
                    dimensions: Number(data.get('dimensions')),
                    ...(apiKey ? { apiKey } : {}),
                  },
                  verified,
                );
              }}
            >
              <div className="memory-settings-api-fields">
                <label className="memory-settings-field">
                  {t('settings.embedding.endpoint')}
                  <input
                    name="endpoint"
                    type="url"
                    spellCheck={false}
                    defaultValue={status.custom?.endpoint}
                    placeholder="https://example.com/v1/embeddings"
                    disabled={busy}
                    required
                  />
                </label>
                <label className="memory-settings-field">
                  {t('settings.embedding.model')}
                  <input
                    name="model"
                    maxLength={256}
                    defaultValue={status.custom?.model}
                    disabled={busy}
                    required
                  />
                </label>
                <label className="memory-settings-field">
                  {t('settings.embedding.dimensions')}
                  <input
                    name="dimensions"
                    type="number"
                    min={1}
                    max={8192}
                    step={1}
                    defaultValue={status.custom?.dimensions}
                    disabled={busy}
                    required
                  />
                </label>
                <label className="memory-settings-field">
                  {t('settings.embedding.key')}
                  <input
                    name="apiKey"
                    type="password"
                    autoComplete="off"
                    maxLength={4096}
                    disabled={busy}
                  />
                </label>
              </div>
              <p className="memory-settings-hint">{t('settings.embedding.consentCustom')}</p>
              {verified && (
                <p className="memory-settings-hint" role="status">
                  {t('settings.embedding.verified')}
                </p>
              )}
              <div className="memory-settings-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => setEditingCustom(false)}
                >
                  {t('settings.embedding.cancel')}
                </button>
                <button type="submit" disabled={busy}>
                  {t(
                    verified ? 'settings.embedding.switchCustom' : 'settings.embedding.verifyOnly',
                  )}
                </button>
              </div>
            </form>
          )}
          {status.restartRequired && selection !== 'local' && (
            <div className="memory-settings-actions">
              <button
                type="button"
                disabled={busy || downloading}
                onClick={() => {
                  setBusy(true);
                  void apply().finally(() => setBusy(false));
                }}
              >
                {t('settings.embedding.confirmSwitch')}
              </button>
            </div>
          )}
        </>
      )}
      {rebuilding && (
        <p className="memory-settings-hint" role="status">
          {t('settings.embedding.rebuilding')}
        </p>
      )}
      {busy && (
        <p className="memory-settings-hint" role="status">
          {t(
            choosing === 'account'
              ? 'settings.embedding.checkingAccount'
              : 'settings.embedding.working',
          )}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
