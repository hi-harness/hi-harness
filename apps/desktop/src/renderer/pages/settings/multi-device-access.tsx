import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { Button } from '@heroui/react/button';
import type {
  AccountView,
  AgentView,
  DeviceGrantView,
  DevicePlatform,
  DirectAccessStatusView,
  DirectAccessSettingsUpdate,
  HubAccessSettingsUpdate,
  PairingTicketView,
} from '@hi-harness/contracts';
import { deviceClient } from '../../host/chat-client.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { UiSelect } from '../../ui/ui-select.js';
import { DirectSettingsForm, HubSettingsForm, ServiceNameForm } from './multi-device-forms.js';
import { LoadingLabel } from '../../ui/loading.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { GuestUpgradeDialog } from '../accounts/guest-upgrade-drawer.js';
import { SelfSignedRoot } from './self-signed-root.js';
import { SettingsFieldGroup } from './settings-field-group.js';
import { SettingsFormDialog } from './settings-form-dialog.js';
import { SettingsFormCopy, SettingsFormRow } from './settings-form-row.js';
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

function DeviceStatusDot({ online }: { online: DeviceGrantView['online'] }) {
  if (typeof online !== 'boolean') return null;
  const label = t(online ? 'settings.devices.online' : 'settings.devices.offline');
  return (
    <span
      className="multi-device-status-dot"
      role="img"
      aria-label={label}
      data-ui-tooltip={label}
      data-online={online}
    />
  );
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

type Transport = 'tls' | 'direct-e2ee' | 'hub';

export function MultiDeviceAccessSettings(props: MultiDeviceAccessSettingsProps) {
  const { session } = props;
  return (
    <AccountDeviceSettings
      key={JSON.stringify([session.account.tenantId, session.account.accountId])}
      {...props}
    />
  );
}
function AccountDeviceSettings({ session }: MultiDeviceAccessSettingsProps) {
  const isLocalGuest = session.account.kind === 'local';
  const toggleLabelId = useId();
  const hubLabelId = useId();
  const legacyHintId = useId();
  const [accountModalOpen, setAccountModalOpen] = useState(false);

  const [status, setStatus] = useState<DirectAccessStatusView>();
  const [devices, setDevices] = useState<DeviceGrantView[]>([]);
  const [loading, setLoading] = useState(!isLocalGuest);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadCount, setReloadCount] = useState(0);

  const [savingSettings, setSavingSettings] = useState(false);
  const [selectedEndpoint, setSelectedEndpoint] = useState('');
  const [renaming, setRenaming] = useState<DeviceGrantView>();
  const [refreshFailed, setRefreshFailed] = useState(false);

  const [ticket, setTicket] = useState<
    Pick<PairingTicketView, 'pairingUri' | 'expiresAt'> & {
      transport: Transport;
    }
  >();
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
    setQrDataUrl('');
    QRCode.toDataURL(ticket.pairingUri, {
      width: 640,
      margin: 4,
      errorCorrectionLevel: 'M',
    }).then(
      (url) => {
        if (active) setQrDataUrl(url);
      },
      () => {
        if (active) showError(t('settings.devices.qrFailed'));
      },
    );
    return () => {
      active = false;
    };
  }, [ticket, showError]);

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

  const busy = savingSettings || pairingBusy || Boolean(revokingId);
  const watching = Boolean(status?.hub?.enabled || status?.listening || ticket);
  useEffect(() => {
    if (isLocalGuest || busy || !watching) return;
    let active = true;
    let timer: number;
    async function refresh() {
      try {
        if (document.visibilityState !== 'hidden') {
          const [next, list] = await Promise.all([
            deviceClient.directAccessStatus(),
            deviceClient.listDevices(),
          ]);
          if (!active) return;
          setRefreshFailed(false);
          setStatus(next);
          setDevices([...list.items]);
          setNowMs(Date.now());
          if (
            ticket &&
            (ticket.transport === 'hub'
              ? next.hub?.state !== 'connected'
              : !next.listening && !next.publicUrl)
          )
            setTicket(undefined);
        }
      } catch {
        if (active) setRefreshFailed(true);
      }
      if (active) timer = window.setTimeout(refresh, 3000);
    }
    timer = window.setTimeout(refresh, 1800);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [isLocalGuest, busy, watching, ticket]);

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
        <GuestUpgradeDialog open={accountModalOpen} onClose={() => setAccountModalOpen(false)} />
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

  const hub = status.hub;
  const relayOrigin = hub?.relayUrl.replace(/^wss:/, 'https:');
  const conflict = Boolean(
    relayOrigin &&
      (status.customEndpoints.includes(relayOrigin) || status.publicUrl === relayOrigin),
  );
  const endpoints = (
    status.listening ? status.endpoints : status.publicUrl ? [status.publicUrl] : []
  ).filter((url) => url !== relayOrigin);
  const endpoint = endpoints.includes(selectedEndpoint) ? selectedEndpoint : endpoints[0];
  const canPair = Boolean(endpoint) && !refreshFailed;
  const legacyHint = refreshFailed
    ? t('settings.devices.loadFailed')
    : conflict
      ? t('settings.devices.tlsConflict')
      : !endpoint
        ? t(status.enabled ? 'settings.devices.tlsNotReady' : 'settings.devices.tlsEnableDirect')
        : undefined;
  const connected = hub?.state === 'connected' && !refreshFailed;
  const tlsLabel =
    status.tlsSource === 'imported'
      ? t('settings.devices.imported')
      : status.tlsMode === 'custom_cert'
        ? t('settings.devices.configured')
        : t('settings.devices.selfSigned');

  async function updateSettings(
    change: () => Promise<DirectAccessStatusView>,
    failure: string,
    path: 'direct' | 'hub' | 'name',
  ) {
    if (busy) return false;
    setSavingSettings(true);
    setErrorMessage(undefined);
    try {
      const updated = await change();
      setStatus(updated);
      setRefreshFailed(false);
      if (
        path === 'name' ||
        (path === 'hub' && updated.hub?.relayUrl !== hub?.relayUrl) ||
        (ticket && (ticket.transport === 'hub') === (path === 'hub'))
      )
        setTicket(undefined);
      showNotice(t('settings.devices.saved'));
      return true;
    } catch {
      showError(failure);
      try {
        setStatus(await deviceClient.directAccessStatus());
      } catch {
        setRefreshFailed(true);
      }
      return false;
    } finally {
      setSavingSettings(false);
    }
  }
  function saveDirect(input: DirectAccessSettingsUpdate) {
    return updateSettings(
      () => deviceClient.updateDirectAccess(input),
      t(
        input.tls?.source === 'imported'
          ? 'settings.devices.importError'
          : 'settings.devices.updateFailed',
      ),
      input.serviceName === undefined ? 'direct' : 'name',
    );
  }
  function saveHub(input: HubAccessSettingsUpdate) {
    return updateSettings(
      () => deviceClient.updateHubAccess(input),
      t('settings.devices.hubFailed'),
      'hub',
    );
  }

  async function handleGeneratePairing(transport: Transport) {
    if (pairingBusy) return;
    // Issuing a new code retires the old one even if the reply never reaches us.
    setTicket(undefined);
    setQrDataUrl('');
    setPairingBusy(true);
    try {
      const issued = await deviceClient.createPairing(
        transport === 'tls'
          ? undefined
          : transport === 'hub'
            ? { transport }
            : {
                transport,
                ...(endpoint && (endpoints.length > 1 || conflict) ? { endpoint } : {}),
              },
      );
      setNowMs(Date.now());
      setTicket({ ...issued, transport });
      if (transport === 'tls' && ticket?.transport === 'tls')
        showNotice(t('settings.devices.tlsRefreshed'));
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
      const result = await deviceClient.revokeDevice(device.deviceId);
      if (!result.revoked) throw new Error('Device unavailable');
      setDevices((items) => items.filter((item) => item.deviceId !== device.deviceId));
      setConfirmRevoke(undefined);
      showNotice(t('settings.devices.revokedToast', { name: device.deviceName }));
    } catch {
      showError(t('settings.devices.revokeFailed'));
    } finally {
      setRevokingId('');
    }
  }

  const expired = Boolean(ticket) && remainingMs <= 0;
  const qrPanel = ticket && (
    <div className="multi-device-qr-panel">
      <h4 className="settings-form-label">{t(`settings.devices.qrTitle.${ticket.transport}`)}</h4>
      <div className="multi-device-qr-body">
        {qrDataUrl && !expired && (
          <div className="multi-device-qr-frame">
            <img
              src={qrDataUrl}
              alt={t(`settings.devices.qrTitle.${ticket.transport}`)}
              onLoad={(event) =>
                event.currentTarget
                  .closest('.multi-device-qr-panel')
                  ?.scrollIntoView({ block: 'nearest' })
              }
            />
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
              isDisabled={busy || refreshFailed}
              onPress={() => void handleGeneratePairing(ticket.transport)}
            >
              {t('settings.devices.refreshQr')}
            </Button>
          </div>
          <div className="multi-device-quiet-actions">
            <button
              type="button"
              className="multi-device-text-action"
              disabled={busy}
              onClick={() => setTicket(undefined)}
            >
              {t('settings.devices.hideQr')}
            </button>
            <button
              type="button"
              className="multi-device-text-action"
              data-tone="danger"
              disabled={busy}
              onClick={() => void handleClearPairing()}
            >
              {t('settings.devices.revokeQrAndHide')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  function pairButton(transport: Exclude<Transport, 'tls'>, available: boolean) {
    return (
      <Button
        className="pill primary"
        variant="primary"
        size="sm"
        isDisabled={!available || busy}
        onPress={() => void handleGeneratePairing(transport)}
      >
        {t('settings.devices.showQr')}
      </Button>
    );
  }
  const forms = { status, busy, save: saveDirect, error: showError };
  const hubState = !hub?.relayUrl
    ? t('settings.devices.unconfigured')
    : !hub.enabled
      ? t('settings.devices.off')
      : t(`settings.devices.hub.${hub.state}`);
  return (
    <div className="multi-device-access grouped-settings">
      <SettingsFieldGroup
        title={t('settings.devices.serviceName')}
        description={t('settings.devices.nameHint')}
        cardClassName="settings-rows-card"
      >
        <ServiceNameForm {...forms} />
      </SettingsFieldGroup>
      <SettingsFieldGroup
        title={t('settings.devices.directAccessTitle')}
        description={t('settings.devices.directAccessDescription')}
        cardClassName="settings-rows-card"
      >
        <SettingsFormRow
          label={t('settings.devices.encryptedPair')}
          labelId={toggleLabelId}
          description={
            <span
              className="multi-device-status-inline"
              data-listening={status.listening && !refreshFailed}
            >
              <span className="multi-device-status-dot" aria-hidden="true" />
              {refreshFailed
                ? t('settings.devices.unknown')
                : status.listening && status.listenAddress
                  ? t('settings.devices.listeningAt', { address: status.listenAddress })
                  : t('settings.devices.notListening')}{' '}
              · {tlsLabel}
            </span>
          }
          action={
            <div className="multi-device-actions">
              {pairButton('direct-e2ee', canPair)}
              <UiSwitch
                checked={status.enabled}
                disabled={busy}
                aria-labelledby={toggleLabelId}
                onClick={() => void saveDirect({ enabled: !status.enabled })}
              />
            </div>
          }
        />
        {conflict && (
          <p className="multi-device-warning" role="alert">
            {t('settings.devices.conflict', { address: relayOrigin! })}
          </p>
        )}
        {endpoint && (
          <div className="multi-device-target">
            {endpoints.length > 1 ? (
              <UiSelect
                label={t('settings.devices.pairAddress')}
                value={endpoint}
                options={endpoints.map((value) => ({
                  value,
                  label: value,
                  detail: t(
                    status.customEndpoints.includes(value)
                      ? 'settings.devices.endpointCustom'
                      : 'settings.devices.endpointAuto',
                  ),
                }))}
                disabled={busy}
                onChange={(value) => {
                  setSelectedEndpoint(value);
                  if (ticket?.transport === 'direct-e2ee') setTicket(undefined);
                }}
              />
            ) : (
              <small>
                {t('settings.devices.pairAddress')} · {endpoint}
              </small>
            )}
          </div>
        )}
        {ticket?.transport === 'direct-e2ee' && qrPanel}
        <DirectSettingsForm {...forms} copy={handleCopyText} />
        <div className="multi-device-legacy">
          <button
            className="multi-device-text-action"
            type="button"
            disabled={busy || !canPair || conflict}
            aria-describedby={legacyHint ? legacyHintId : undefined}
            onClick={() => void handleGeneratePairing('tls')}
          >
            {t('settings.devices.tlsPair')}
          </button>
          {legacyHint && (
            <div className="settings-form-description" id={legacyHintId}>
              {legacyHint}
            </div>
          )}
        </div>
        {ticket?.transport === 'tls' && qrPanel}
        {endpoint &&
          !conflict &&
          !refreshFailed &&
          !status.error &&
          status.enabled &&
          status.listening &&
          status.tlsMode === 'self_signed' &&
          status.tlsSource === 'self_signed' &&
          status.selfSignedRoot && (
            <SelfSignedRoot
              root={status.selfSignedRoot}
              endpoint={endpoint}
              copy={handleCopyText}
            />
          )}
      </SettingsFieldGroup>
      <SettingsFieldGroup
        title={t('settings.devices.hubTitle')}
        description={t('settings.devices.hubHint')}
        cardClassName="settings-rows-card"
      >
        <SettingsFormRow
          label={t('settings.devices.hubPair')}
          labelId={hubLabelId}
          description={
            <span className="multi-device-status-inline" data-listening={connected}>
              <span className="multi-device-status-dot" aria-hidden="true" />
              {refreshFailed ? t('settings.devices.unknown') : hubState}
              {hub?.relayUrl && ' · ' + hub.relayUrl}
            </span>
          }
          action={
            <div className="multi-device-actions">
              {pairButton('hub', connected)}
              <UiSwitch
                checked={Boolean(hub?.enabled)}
                disabled={busy || !hub?.relayUrl}
                aria-labelledby={hubLabelId}
                onClick={() => void saveHub({ enabled: !hub?.enabled })}
              />
            </div>
          }
        />
        {ticket?.transport === 'hub' && qrPanel}
        {hub ? (
          <details className="multi-device-hub" key={hub.relayUrl} open={!hub.relayUrl}>
            <summary>{t('settings.devices.hubSetup')}</summary>
            <HubSettingsForm hub={hub} busy={busy} save={saveHub} error={showError} />
          </details>
        ) : (
          <p className="multi-device-empty">{t('settings.devices.upgrade')}</p>
        )}
      </SettingsFieldGroup>
      {refreshFailed && (
        <FeedbackToast tone="danger" timeout={0}>
          {t('settings.devices.loadFailed')}
        </FeedbackToast>
      )}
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
                  label={
                    <>
                      {device.alias || device.deviceName}
                      <DeviceStatusDot online={device.online} />
                      {device.deviceModel &&
                        device.deviceModel !== (device.alias || device.deviceName) &&
                        ` · ${device.deviceModel}`}
                    </>
                  }
                  description={t(
                    device.grantSource === 'password'
                      ? 'settings.devices.deviceMeta.password'
                      : 'settings.devices.deviceMeta',
                    {
                      platform: formatPlatform(device.platform),
                      lastSeen: formatLastActive(device.lastSeenAt, nowMs),
                    },
                  )}
                />
                <div className="multi-device-actions">
                  {device.online !== undefined && (
                    <Button
                      variant="secondary"
                      size="sm"
                      isDisabled={busy}
                      onPress={() => setRenaming(device)}
                    >
                      {t('settings.devices.rename')}
                    </Button>
                  )}
                  <Button
                    className="pill multi-device-danger-btn"
                    variant="danger-soft"
                    size="sm"
                    isDisabled={Boolean(revokingId)}
                    onPress={() => setConfirmRevoke(device)}
                  >
                    {revokingId === device.deviceId && !renaming
                      ? t('settings.devices.revoking')
                      : t('settings.devices.revoke')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SettingsFieldGroup>

      {renaming && (
        <SettingsFormDialog
          title={t('settings.devices.rename')}
          busy={busy}
          onClose={() => setRenaming(undefined)}
          submitLabel={t('desktop.action.save')}
          onSubmit={async (form) => {
            const alias = String(new FormData(form).get('alias')).trim();
            setRevokingId(renaming.deviceId);
            try {
              const { device } = await deviceClient.renameDevice(renaming.deviceId, alias);
              if (!device) throw new Error('Device unavailable');
              setDevices((items) =>
                items.map((item) =>
                  item.deviceId === device.deviceId ? { ...item, ...device } : item,
                ),
              );
              setRenaming(undefined);
            } catch {
              showError(t('settings.devices.renameFailed'));
            } finally {
              setRevokingId('');
            }
          }}
        >
          <input
            name="alias"
            maxLength={64}
            required
            defaultValue={renaming.alias ?? renaming.deviceName}
            aria-label={t('settings.devices.rename')}
          />
        </SettingsFormDialog>
      )}

      {confirmRevoke && (
        <SettingsFormDialog
          title={t('settings.devices.revokeConfirmTitle', {
            name: confirmRevoke.alias || confirmRevoke.deviceName,
          })}
          onClose={() => setConfirmRevoke(undefined)}
          submitLabel={t('settings.devices.revokeConfirmAction')}
          busy={revokingId === confirmRevoke.deviceId}
          onSubmit={() => handleRevokeDevice(confirmRevoke)}
        >
          <p>
            {t('settings.devices.revokeConfirmBody', {
              name: confirmRevoke.alias || confirmRevoke.deviceName,
            })}
          </p>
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
