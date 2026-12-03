import { FeedbackToast } from '../../ui/result-toast.js';
import { Input } from '@heroui/react/input';
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  DesktopEmbeddingChange,
  DesktopEmbeddingMode,
  DesktopEmbeddingStatus,
} from '@hh/contracts';
import { installedWindows, windowsRequest } from '../../host/desktop-bridge.js';
import { desktopIdentity } from '../../host/account-client.js';
import { memoryClient } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { SettingsFieldGroup } from '../settings/settings-field-group.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { UiSelect } from '../../ui/ui-select.js';

const mib = (bytes: number) => (bytes / 1048576).toFixed(1);

export function EmbeddingSettings({ children }: { children?: ReactNode }) {
  const [status, setStatus] = useState<DesktopEmbeddingStatus>();
  const [choosing, setChoosing] = useState<'custom' | 'keyword'>();
  const [saving, setSaving] = useState<DesktopEmbeddingChange['mode']>();
  const [restarting, setRestarting] = useState(false);
  const busy = Boolean(saving) || restarting;
  const canRestart = installedWindows() || Boolean(window.webkit?.messageHandlers?.hh);
  const [verified, setVerified] = useState(false);
  const [customValid, setCustomValid] = useState(false);
  const checkCustomForm = useCallback((fields: HTMLFieldSetElement | null) => {
    if (fields) {
      const model = fields.elements.namedItem('model') as HTMLInputElement;
      setCustomValid(Boolean(fields.form?.matches(':valid') && model.value.trim()));
    }
  }, []);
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
    setRestarting(true);
    setError('');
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
    } finally {
      setRestarting(false);
    }
  }

  async function update(change: DesktopEmbeddingChange, activate = false) {
    setSaving(change.mode);
    setError('');
    try {
      const updated = await memoryClient.setEmbeddingSettings(change);
      setStatus(updated);
      if (change.mode === 'validate-custom') {
        setVerified(true);
      } else {
        setChoosing(undefined);
        if (activate && updated.restartRequired && canRestart) await apply();
      }
    } catch {
      setError(
        t(
          change.mode === 'account'
            ? 'settings.embedding.accountError'
            : change.mode === 'custom' || change.mode === 'validate-custom'
              ? 'settings.embedding.saveError'
              : 'settings.embedding.modeSaveError',
        ),
      );
    } finally {
      setSaving(undefined);
    }
  }

  function choose(value: string) {
    const option = choices.find((item) => item.value === value);
    if (!option || option.value === 'disabled') return;
    setError('');
    setVerified(false);
    switch (option.value) {
      case 'custom':
      case 'keyword':
        setChoosing(option.value);
        break;
      case 'account':
        void update({ mode: 'account', consent: true }, true);
        break;
      case 'local':
      case 'configured':
        void update({ mode: option.value }, option.value === 'configured');
        break;
    }
  }

  function closeDialog() {
    setError('');
    setVerified(false);
    setChoosing(undefined);
  }

  function saveCustom(form: HTMLFormElement) {
    const data = new FormData(form);
    const apiKey = String(data.get('apiKey') ?? '').trim();
    return update(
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
  const selection = saving === 'account' || saving === 'local' ? saving : status?.selected;
  const detail =
    status && selection !== status.active
      ? t('settings.embedding.stillUsing', { mode: t(`settings.embedding.mode.${status.active}`) })
      : activeDetail;
  const accountIssue = selection === 'account' && !saving ? status?.accountCheck : undefined;
  const downloadedBytes = status?.download?.bytes ?? 0;
  const checkingLocal = downloading && downloadedBytes >= (status?.localDownloadBytes ?? Infinity);

  return (
    <SettingsFieldGroup title={t('settings.embedding.title')} cardClassName="memory-settings">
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
          {selection === 'custom' && !status.restartRequired && (
            <div className="memory-settings-actions">
              <button
                type="button"
                className="embedding-action"
                disabled={busy}
                onClick={() => choose('custom')}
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
                {!status.localAvailable ? (
                  <FeedbackToast blocking>{t('settings.embedding.localUnsupported')}</FeedbackToast>
                ) : status.download?.state === 'failed' ? (
                  <FeedbackToast blocking>{t('settings.embedding.download.failed')}</FeedbackToast>
                ) : (
                  <p className="memory-settings-hint" role="status">
                    {t(
                      status.download?.state === 'cancelled'
                        ? 'settings.embedding.download.cancelled'
                        : 'settings.embedding.localWaiting',
                    )}
                  </p>
                )}
                {status.localAvailable && saving !== 'local' && (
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
              <FeedbackToast blocking>
                {t(
                  accountIssue === 'quota'
                    ? 'settings.embedding.accountQuota'
                    : 'settings.embedding.accountError',
                )}
              </FeedbackToast>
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

          {choosing === 'custom' && (
            <SettingsFormDialog
              title={t('settings.embedding.editCustom')}
              submitLabel={t(
                saving
                  ? 'settings.embedding.working'
                  : verified
                    ? 'settings.embedding.switchCustom'
                    : 'settings.embedding.verifyOnly',
              )}
              busy={busy}
              onClose={closeDialog}
              onSubmit={saveCustom}
              submitDisabled={!customValid}
            >
              <fieldset
                ref={checkCustomForm}
                disabled={busy}
                className="memory-settings-api-fields"
                onChange={(event) => {
                  checkCustomForm(event.currentTarget);
                  setVerified(false);
                  setError('');
                }}
              >
                <label className="settings-form-field">
                  {t('settings.embedding.endpoint')}
                  <Input
                    variant="secondary"
                    name="endpoint"
                    type="url"
                    spellCheck={false}
                    defaultValue={status.custom?.endpoint}
                    placeholder="https://example.com/v1/embeddings"
                    required
                  />
                </label>
                <label className="settings-form-field">
                  {t('settings.embedding.model')}
                  <Input
                    variant="secondary"
                    name="model"
                    maxLength={256}
                    defaultValue={status.custom?.model}
                    required
                  />
                </label>
                <label className="settings-form-field">
                  {t('settings.embedding.dimensions')}
                  <Input
                    variant="secondary"
                    name="dimensions"
                    type="number"
                    min={1}
                    max={8192}
                    step={1}
                    defaultValue={status.custom?.dimensions}
                    required
                  />
                </label>
                <label className="settings-form-field">
                  {t('settings.embedding.key')}
                  <Input
                    variant="secondary"
                    name="apiKey"
                    type="password"
                    autoComplete="off"
                    maxLength={4096}
                  />
                </label>
              </fieldset>
              <p className="memory-settings-hint">{t('settings.embedding.consentCustom')}</p>
              {verified && <FeedbackToast>{t('settings.embedding.verified')}</FeedbackToast>}
              {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
            </SettingsFormDialog>
          )}
          {choosing === 'keyword' && (
            <SettingsFormDialog
              title={t('settings.embedding.switchKeyword')}
              submitLabel={t(
                saving ? 'settings.embedding.working' : 'settings.embedding.confirmSwitch',
              )}
              busy={busy}
              onClose={closeDialog}
              onSubmit={() => update({ mode: 'keyword' }, true)}
            >
              <p>{t('settings.embedding.detail.keyword')}</p>
              <p className="memory-settings-hint">
                {t(
                  canRestart
                    ? 'settings.embedding.confirmRestart'
                    : 'settings.embedding.confirmManualRestart',
                )}
              </p>
              {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
            </SettingsFormDialog>
          )}
          {status.restartRequired && !choosing && (
            <div className="embedding-restart-feedback">
              <FeedbackToast tone={error ? 'danger' : 'default'}>
                {error ||
                  t(
                    restarting
                      ? 'settings.embedding.restarting'
                      : 'settings.embedding.savedRestart',
                    {
                      mode: t(`settings.embedding.mode.${status.selected}`),
                    },
                  )}
              </FeedbackToast>
              {canRestart && !restarting && (
                <button
                  className="embedding-action"
                  type="button"
                  disabled={busy || downloading}
                  onClick={() => void apply()}
                >
                  {t('settings.embedding.apply')}
                </button>
              )}
            </div>
          )}
        </>
      )}
      {rebuilding && (
        <p className="memory-settings-hint" role="status">
          {t('settings.embedding.rebuilding')}
        </p>
      )}
      {saving && !choosing && !restarting && (
        <p className="memory-settings-hint" role="status">
          {t(
            saving === 'account'
              ? 'settings.embedding.checkingAccount'
              : 'settings.embedding.working',
          )}
        </p>
      )}
      {error && !choosing && !status?.restartRequired && (
        <FeedbackToast tone="danger">{error}</FeedbackToast>
      )}
    </SettingsFieldGroup>
  );
}
