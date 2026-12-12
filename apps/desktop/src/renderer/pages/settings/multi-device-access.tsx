import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'qrcode';
import { Button } from '@heroui/react/button';
import type {
  AccountView,
  AgentView,
  DeviceGrantView,
  DevicePlatform,
  DirectAccessStatusView,
  PairingTicketView,
} from '@hi-harness/contracts';
import { deviceClient } from '../../host/chat-client.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { Drawer, Icon, SettingsDetailContext } from '../../ui/components.js';
import { LoadingLabel } from '../../ui/loading.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { AccountForm } from '../accounts/account-form.js';
import { changeIdentity, useAccountLoginOptions } from '../accounts/accounts.js';
import { SettingsFieldGroup } from './settings-field-group.js';
import { SettingsFormDialog } from './settings-form-dialog.js';
import {
  SettingsFormCopy,
  SettingsFormGroup,
  SettingsFormLabel,
  SettingsFormRow,
} from './settings-form-row.js';
import './multi-device-access.css';

interface MultiDeviceAccessSettingsProps {
  session: { account: AccountView; agent: AgentView };
  onAccountChange(account: AccountView): void;
  onAgentChange(agent: AgentView): void;
}

function formatPlatform(platform: DevicePlatform): string {
  switch (platform) {
    case 'ios':
      return t('settings.devices.platform.ios');
    case 'android':
      return t('settings.devices.platform.android');
    case 'web':
      return t('settings.devices.platform.web');
    case 'desktop':
      return t('settings.devices.platform.desktop');
  }
}

function formatShortFingerprint(fp: string): string {
  if (fp.length <= 20) return fp;
  return `${fp.slice(0, 10)}…${fp.slice(-10)}`;
}

function formatLastActive(iso: string, nowMs: number): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  const deltaSeconds = Math.max(0, Math.floor((nowMs - time) / 1000));
  if (deltaSeconds < 60) {
    return t('settings.devices.lastSeenJustNow');
  }
  const deltaMinutes = Math.floor(deltaSeconds / 60);
  if (deltaMinutes < 60) {
    return t('settings.devices.lastSeenMinutesAgo', { count: deltaMinutes });
  }
  return new Intl.DateTimeFormat(desktopLanguage(), {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(time));
}

function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function validateHttpsOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== trimmed ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function GuestUpgradeDrawer({ onClose }: { onClose(): void }) {
  const { options, error } = useAccountLoginOptions();
  const [busy, setBusy] = useState(false);
  const providers = options?.items ?? [];
  const transferGuest = options?.transferGuest;

  return (
    <Drawer
      title={t('settings.devices.guestAction')}
      className="prd-dialog multi-device-auth-drawer"
      focusTitleOnOpen
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      {!options && !error ? (
        <LoadingLabel>{t('settings.accounts.preparingSignIn')}</LoadingLabel>
      ) : (
        <AccountForm
          initialMode="register"
          transferGuest={transferGuest}
          providers={providers}
          onExternalLogin={(providerId) =>
            changeIdentity('externalLogin', { providerId }, false, {
              skipOnboarding: true,
              returnHash: '#devices',
            })
          }
          onBusyChange={setBusy}
          onSubmit={({ action, input }) =>
            changeIdentity(action, input, false, {
              skipOnboarding: true,
              returnHash: '#devices',
            })
          }
        >
          {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
        </AccountForm>
      )}
    </Drawer>
  );
}

export function MultiDeviceAccessSettings({ session }: MultiDeviceAccessSettingsProps) {
  const isLocalGuest = session.account.kind === 'local';
  const toggleLabelId = useId();
  const advancedPanelId = useId();
  const [accountModalOpen, setAccountModalOpen] = useState(false);

  const [status, setStatus] = useState<DirectAccessStatusView>();
  const [devices, setDevices] = useState<DeviceGrantView[]>([]);
  const [loading, setLoading] = useState(!isLocalGuest);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadCount, setReloadCount] = useState(0);

  const [savingSettings, setSavingSettings] = useState(false);
  const [endpointDraft, setEndpointDraft] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [ticket, setTicket] = useState<PairingTicketView>();
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [confirmRevoke, setConfirmRevoke] = useState<DeviceGrantView>();
  const [revokingId, setRevokingId] = useState('');

  const [notice, setNotice] = useState<{ id: number; text: string }>();
  const [errorMessage, setErrorMessage] = useState<{ id: number; text: string }>();

  const showNotice = useCallback((text: string) => {
    setNotice({ id: Date.now(), text });
  }, []);

  const showError = useCallback((text: string) => {
    setErrorMessage({ id: Date.now(), text });
  }, []);

  useEffect(() => {
    if (isLocalGuest) {
      setLoading(false);
      setLoadFailed(false);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadFailed(false);
    Promise.all([deviceClient.directAccessStatus(), deviceClient.listDevices()]).then(
      ([nextStatus, nextDevices]) => {
        if (!active) return;
        setStatus(nextStatus);
        setDevices([...nextDevices.items]);
        setLoading(false);
      },
      () => {
        if (!active) return;
        setLoadFailed(true);
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [isLocalGuest, reloadCount]);

  useEffect(() => {
    if (!ticket) {
      setQrDataUrl('');
      return;
    }
    let active = true;
    QRCode.toDataURL(ticket.pairingUri, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: 'M',
    }).then(
      (url) => {
        if (active) setQrDataUrl(url);
      },
      () => {
        if (active) setQrDataUrl('');
      },
    );
    return () => {
      active = false;
    };
  }, [ticket]);

  useEffect(() => {
    if (!ticket) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [ticket]);

  const remainingMs = useMemo(() => {
    if (!ticket) return 0;
    const expires = Date.parse(ticket.expiresAt);
    if (!Number.isFinite(expires)) return 0;
    return Math.max(0, expires - nowMs);
  }, [ticket, nowMs]);

  if (isLocalGuest) {
    return (
      <div className="multi-device-access grouped-settings">
        <SettingsFieldGroup
          title={t('settings.devices.guestTitle')}
          description={t('settings.devices.guestSubtitle')}
          cardClassName="settings-rows-card"
        >
          <div className="multi-device-guest-card">
            <p>{t('settings.devices.guestBody')}</p>
            <div className="multi-device-actions">
              <Button
                className="pill primary"
                variant="primary"
                size="sm"
                onPress={() => setAccountModalOpen(true)}
              >
                {t('settings.devices.guestAction')}
              </Button>
            </div>
          </div>
        </SettingsFieldGroup>
        {createPortal(
          <SettingsDetailContext.Provider value={null}>
            <OverlayPresence>
              {accountModalOpen && (
                <GuestUpgradeDrawer onClose={() => setAccountModalOpen(false)} />
              )}
            </OverlayPresence>
          </SettingsDetailContext.Provider>,
          document.body,
        )}
      </div>
    );
  }

  if (loadFailed) {
    return (
      <FeedbackToast
        tone="danger"
        timeout={0}
        action={{
          children: t('settings.connections.retry'),
          onPress: () => setReloadCount((count) => count + 1),
        }}
      >
        {t('settings.devices.loadFailed')}
      </FeedbackToast>
    );
  }

  if (loading || !status) {
    return <LoadingLabel>{t('settings.devices.loading')}</LoadingLabel>;
  }

  async function toggleDirectAccess() {
    if (savingSettings || !status) return;
    const nextEnabled = !status.enabled;
    setSavingSettings(true);
    try {
      const updated = await deviceClient.updateDirectAccess({ enabled: nextEnabled });
      setStatus(updated);
      if (!updated.enabled) {
        setTicket(undefined);
      }
      showNotice(
        updated.enabled ? t('settings.devices.enabledToast') : t('settings.devices.disabledToast'),
      );
    } catch {
      showError(t('settings.devices.updateFailed'));
      await deviceClient
        .directAccessStatus()
        .then(setStatus)
        .catch(() => {});
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleAddEndpoint(event: React.FormEvent) {
    event.preventDefault();
    if (savingSettings || !status) return;
    const normalized = validateHttpsOrigin(endpointDraft);
    if (!normalized) {
      showError(t('settings.devices.invalidEndpoint'));
      return;
    }
    if (status.customEndpoints.includes(normalized)) {
      setEndpointDraft('');
      return;
    }
    setSavingSettings(true);
    try {
      const updated = await deviceClient.updateDirectAccess({
        customEndpoints: [...status.customEndpoints, normalized],
      });
      setStatus(updated);
      setEndpointDraft('');
      setTicket(undefined);
      showNotice(t('settings.devices.endpointAdded'));
    } catch {
      showError(t('settings.devices.updateFailed'));
      await deviceClient
        .directAccessStatus()
        .then(setStatus)
        .catch(() => {});
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleRemoveEndpoint(endpoint: string) {
    if (savingSettings || !status) return;
    setSavingSettings(true);
    try {
      const updated = await deviceClient.updateDirectAccess({
        customEndpoints: status.customEndpoints.filter((item) => item !== endpoint),
      });
      setStatus(updated);
      setTicket(undefined);
      showNotice(t('settings.devices.endpointRemoved'));
    } catch {
      showError(t('settings.devices.updateFailed'));
      await deviceClient
        .directAccessStatus()
        .then(setStatus)
        .catch(() => {});
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleGeneratePairing() {
    if (pairingBusy) return;
    // Issuing a new code retires the old one even if the reply never reaches us.
    setTicket(undefined);
    setPairingBusy(true);
    try {
      const issued = await deviceClient.createPairing();
      setTicket(issued);
    } catch {
      showError(t('settings.devices.pairingFailed'));
    } finally {
      setPairingBusy(false);
    }
  }

  async function handleClearPairing() {
    if (pairingBusy) return;
    setPairingBusy(true);
    try {
      await deviceClient.clearPairing();
      setTicket(undefined);
      showNotice(t('settings.devices.pairingCleared'));
    } catch {
      showError(t('settings.devices.pairingClearFailed'));
    } finally {
      setPairingBusy(false);
    }
  }

  async function handleCopyText(text: string, message: string) {
    try {
      await navigator.clipboard.writeText(text);
      showNotice(message);
    } catch {
      showError(t('settings.devices.copyFailed'));
    }
  }

  async function handleRevokeDevice(device: DeviceGrantView) {
    if (revokingId) return;
    setRevokingId(device.deviceId);
    try {
      await deviceClient.revokeDevice(device.deviceId);
      setDevices((items) => items.filter((item) => item.deviceId !== device.deviceId));
      setConfirmRevoke(undefined);
      showNotice(t('settings.devices.revokedToast', { name: device.deviceName }));
    } catch {
      showError(t('settings.devices.revokeFailed'));
    } finally {
      setRevokingId('');
    }
  }

  const canPair = status.listening || status.endpoints.length > 0;
  const expired = Boolean(ticket) && remainingMs <= 0;

  return (
    <div className="multi-device-access grouped-settings">
      {/* 1. Direct Access Toggle */}
      <SettingsFieldGroup
        title={t('settings.devices.directAccessTitle')}
        cardClassName="settings-rows-card"
      >
        <SettingsFormGroup>
          <SettingsFormRow
            label={t('settings.devices.enableLabel')}
            labelId={toggleLabelId}
            description={
              status.enabled ? (
                <span
                  className="multi-device-status-inline"
                  data-listening={status.listening ? 'true' : 'false'}
                >
                  <span className="multi-device-status-dot" aria-hidden="true" />
                  {status.listening
                    ? t('settings.devices.statusSummaryOn')
                    : t('settings.devices.notListening')}
                </span>
              ) : (
                t('settings.devices.enableDescription')
              )
            }
            action={
              <UiSwitch
                checked={status.enabled}
                disabled={savingSettings}
                aria-labelledby={toggleLabelId}
                onClick={() => void toggleDirectAccess()}
              />
            }
          />
        </SettingsFormGroup>
      </SettingsFieldGroup>

      {status.error && <FeedbackToast tone="danger">{status.error}</FeedbackToast>}

      {/* 2. Add Device (QR hidden by default) */}
      <SettingsFieldGroup
        title={t('settings.devices.pairTitle')}
        cardClassName="settings-rows-card"
      >
        <SettingsFormRow
          label={t('settings.devices.pairRowTitle')}
          description={
            canPair
              ? t('settings.devices.pairDescription')
              : t('settings.devices.enableFirstToPair')
          }
          action={
            !ticket ? (
              <Button
                className="pill primary"
                variant="primary"
                size="sm"
                isDisabled={!canPair || pairingBusy}
                onPress={() => void handleGeneratePairing()}
              >
                {pairingBusy ? t('settings.devices.generating') : t('settings.devices.showQr')}
              </Button>
            ) : undefined
          }
        />
        {ticket && (
          <div className="multi-device-qr-panel">
            <div className="multi-device-qr-body">
              {qrDataUrl && (
                <div className="multi-device-qr-frame">
                  <img src={qrDataUrl} alt={t('settings.devices.qrAlt')} />
                </div>
              )}
              <div className="multi-device-qr-info">
                <div
                  className="multi-device-countdown"
                  data-expired={expired ? 'true' : 'false'}
                  role="status"
                >
                  {expired
                    ? t('settings.devices.pairingExpired')
                    : t('settings.devices.pairingCountdown', {
                        time: formatCountdown(remainingMs),
                      })}
                </div>
                <p className="settings-form-description">{t('settings.devices.qrHint')}</p>
                <div className="multi-device-actions">
                  <Button
                    className="pill primary"
                    variant="primary"
                    size="sm"
                    isDisabled={expired}
                    onPress={() =>
                      void handleCopyText(ticket.pairingUri, t('settings.devices.pairingCopied'))
                    }
                  >
                    {t('settings.devices.copyPairingUri')}
                  </Button>
                  <Button
                    className="pill"
                    variant="secondary"
                    size="sm"
                    isDisabled={pairingBusy}
                    onPress={() => void handleGeneratePairing()}
                  >
                    {t('settings.devices.refreshQr')}
                  </Button>
                </div>
                <div className="multi-device-quiet-actions">
                  <button
                    type="button"
                    className="multi-device-text-action"
                    disabled={pairingBusy}
                    onClick={() => setTicket(undefined)}
                  >
                    {t('settings.devices.hideQr')}
                  </button>
                  <button
                    type="button"
                    className="multi-device-text-action"
                    data-tone="danger"
                    disabled={pairingBusy}
                    onClick={() => void handleClearPairing()}
                  >
                    {t('settings.devices.revokeQrAndHide')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </SettingsFieldGroup>

      {/* 3. Authorized Devices */}
      <SettingsFieldGroup
        title={t('settings.devices.authorizedTitle')}
        description={t('settings.devices.authorizedDescription')}
        cardClassName="settings-rows-card"
      >
        {devices.length === 0 ? (
          <p className="multi-device-empty">{t('settings.devices.noDevices')}</p>
        ) : (
          <ul className="multi-device-list">
            {devices.map((device) => (
              <li key={device.deviceId} className="multi-device-row">
                <SettingsFormCopy
                  label={device.deviceName}
                  description={t('settings.devices.deviceMeta', {
                    platform: formatPlatform(device.platform),
                    source:
                      device.grantSource === 'pairing'
                        ? t('settings.devices.source.pairing')
                        : t('settings.devices.source.password'),
                    lastSeen: formatLastActive(device.lastSeenAt, nowMs),
                  })}
                />
                <Button
                  className="pill multi-device-danger-btn"
                  variant="danger-soft"
                  size="sm"
                  isDisabled={Boolean(revokingId)}
                  onPress={() => setConfirmRevoke(device)}
                >
                  {revokingId === device.deviceId
                    ? t('settings.devices.revoking')
                    : t('settings.devices.revoke')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SettingsFieldGroup>

      {/* 4. Collapsible Advanced Connection Settings (collapsed by default) */}
      <section className="multi-device-advanced">
        <button
          type="button"
          className="multi-device-advanced-trigger"
          aria-expanded={advancedOpen}
          aria-controls={advancedPanelId}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          <span className="multi-device-advanced-chevron" aria-hidden="true">
            <Icon name="chevron" />
          </span>
          {t('settings.devices.advancedTitle')}
        </button>

        {advancedOpen && (
          <div
            id={advancedPanelId}
            className="settings-group settings-field-group-card settings-rows-card"
          >
            <SettingsFormGroup>
              <div className="multi-device-meta-grid">
                <div className="multi-device-meta-item">
                  <span className="multi-device-meta-label">
                    {t('settings.devices.listenerStatus')}
                  </span>
                  <span
                    className="multi-device-status-inline"
                    data-listening={status.listening ? 'true' : 'false'}
                  >
                    <span className="multi-device-status-dot" aria-hidden="true" />
                    {status.listening && status.listenAddress
                      ? t('settings.devices.listeningAt', { address: status.listenAddress })
                      : t('settings.devices.notListening')}
                  </span>
                </div>
                <div className="multi-device-meta-item">
                  <span className="multi-device-meta-label">{t('settings.devices.trustMode')}</span>
                  <span>
                    {status.trustMode === 'pin'
                      ? t('settings.devices.trustMode.pin')
                      : t('settings.devices.trustMode.ca')}
                  </span>
                </div>
                {status.trustMode === 'pin' && status.tlsFingerprintSha256 && (
                  <div className="multi-device-meta-item">
                    <span className="multi-device-meta-label">
                      {t('settings.devices.fingerprint')}
                    </span>
                    <div className="multi-device-actions">
                      <code className="multi-device-mono">
                        {formatShortFingerprint(status.tlsFingerprintSha256)}
                      </code>
                      <Button
                        className="settings-row-action"
                        variant="secondary"
                        size="sm"
                        onPress={() =>
                          void handleCopyText(
                            status.tlsFingerprintSha256!,
                            t('settings.devices.fingerprintCopied'),
                          )
                        }
                      >
                        {t('settings.devices.copy')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              <div>
                <div className="multi-device-endpoint-header">
                  <SettingsFormLabel>{t('settings.devices.endpointsTitle')}</SettingsFormLabel>
                  <span className="multi-device-endpoint-tag">
                    {t('settings.devices.endpointsDescription')}
                  </span>
                </div>
                {status.discoveredEndpoints.length > 0 || status.customEndpoints.length > 0 ? (
                  <ul className="multi-device-endpoint-list">
                    {status.discoveredEndpoints.map((endpoint) => (
                      <li key={`auto:${endpoint}`} className="multi-device-endpoint-item">
                        <code className="multi-device-mono">{endpoint}</code>
                        <span className="multi-device-endpoint-tag">
                          {t('settings.devices.endpointAuto')}
                        </span>
                      </li>
                    ))}
                    {status.customEndpoints.map((endpoint) => (
                      <li key={`custom:${endpoint}`} className="multi-device-endpoint-item">
                        <code className="multi-device-mono">{endpoint}</code>
                        <div className="multi-device-actions">
                          <span className="multi-device-endpoint-tag">
                            {t('settings.devices.endpointCustom')}
                          </span>
                          <Button
                            className="settings-row-action"
                            variant="secondary"
                            size="sm"
                            isDisabled={savingSettings}
                            onPress={() => void handleRemoveEndpoint(endpoint)}
                          >
                            {t('settings.devices.remove')}
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="multi-device-empty">{t('settings.devices.noEndpoints')}</p>
                )}
                <form
                  className="multi-device-add-endpoint"
                  onSubmit={(event) => void handleAddEndpoint(event)}
                >
                  <input
                    type="url"
                    value={endpointDraft}
                    disabled={savingSettings}
                    onChange={(event) => setEndpointDraft(event.target.value)}
                    placeholder={t('settings.devices.endpointPlaceholder')}
                    aria-label={t('settings.devices.endpointPlaceholder')}
                  />
                  <Button
                    type="submit"
                    className="pill"
                    variant="secondary"
                    size="sm"
                    isDisabled={savingSettings || !endpointDraft.trim()}
                  >
                    {t('settings.devices.addEndpoint')}
                  </Button>
                </form>
                <p className="multi-device-note">{t('settings.devices.endpointWarning')}</p>
              </div>
            </SettingsFormGroup>
          </div>
        )}
      </section>

      {confirmRevoke && (
        <SettingsFormDialog
          title={t('settings.devices.revokeConfirmTitle', { name: confirmRevoke.deviceName })}
          onClose={() => setConfirmRevoke(undefined)}
          submitLabel={t('settings.devices.revokeConfirmAction')}
          busy={revokingId === confirmRevoke.deviceId}
          onSubmit={() => handleRevokeDevice(confirmRevoke)}
        >
          <p>{t('settings.devices.revokeConfirmBody', { name: confirmRevoke.deviceName })}</p>
        </SettingsFormDialog>
      )}

      {notice && (
        <FeedbackToast key={notice.id} onDismiss={() => setNotice(undefined)}>
          {notice.text}
        </FeedbackToast>
      )}
      {errorMessage && (
        <FeedbackToast
          key={errorMessage.id}
          tone="danger"
          onDismiss={() => setErrorMessage(undefined)}
        >
          {errorMessage.text}
        </FeedbackToast>
      )}
    </div>
  );
}
