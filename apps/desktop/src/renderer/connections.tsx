export { useChannelAuthorization } from './channel-authorization.js';
import { connectionFailure as failure, useChannelAuthorization } from './channel-authorization.js';
import { presentation, hasSetup, setupHost } from './desktop-presentation.js';
import { OverlayPresence } from './overlay-presence.js';
import { desktopBridge, installedWindows, windowsHost, windowsRequest } from './desktop-bridge.js';
import { localizeChannelPresentation } from '@hh/plugin-sdk/browser';
import { ConnectionFailure, ConnectionProgress } from './connection-progress.js';
import { desktopLanguage, t } from './locale.js';
import { useDingTalkConnection, type DingTalkStatusCache } from './dingtalk-connector.js';
import { SettingsListCount } from './settings.js';
import { SettingsListRow } from './settings-list-row.js';
import { ComputerUseAccessPanel } from './computer-use-access.js';
import {
  EgoLiteInstall,
  WindowsEgoLiteNotice,
  type EgoLiteStatusCache,
} from './ego-lite-install.js';
import { useEffect, useRef, useState } from 'react';
import type {
  AccountSessionView,
  ChannelConnectionView,
  ChannelIcon,
  PluginUiView,
} from '@hh/contracts';
import { client } from './chat-client.js';
import { desktopIdentity } from './account-client.js';
import { IconButton, Drawer, Icon, type IconName } from './components.js';
import { composePluginUi, PluginTabs } from './plugin-ui.js';
import { NotificationApplicationList } from './notification-subscriptions.js';
import {
  nativeDesktop,
  notificationStatus,
  notificationSourcePicker,
  openNotificationPermissions,
  type DesktopStatus,
} from './native-channels.js';

type ConnectorCliStatus =
  | { state: 'notInstalled' | 'unknown' }
  | { state: 'installed'; version?: string; login?: 'signedIn' | 'signedOut' | 'account' };

export function useConnectorCliStatus(accountId: string | undefined) {
  const [status, setStatus] = useState<ConnectorCliStatus>();
  const [check, setCheck] = useState(0);
  useEffect(() => {
    let active = true;
    setStatus(undefined);
    const bridge = desktopBridge();
    if (!bridge || !accountId) return;
    void bridge
      .postMessage({
        method: 'connectorCliStatus',
        identity: desktopIdentity(),
        refresh: check > 0,
      })
      .then(
        (result) => {
          if (active) setStatus(result as ConnectorCliStatus);
        },
        () => {
          if (active) setStatus({ state: 'unknown' });
        },
      );
    return () => {
      active = false;
    };
  }, [accountId, check]);
  return {
    status,
    needsAttention:
      status?.state === 'notInstalled' ||
      (status?.state === 'installed' && status.login === 'signedOut'),
    recheck: () => setCheck((value) => value + 1),
  };
}

const sourceIcons: Record<ChannelIcon, IconName> = {
  mail: 'mail',
  message: 'chat',
  calendar: 'calendar',
  document: 'file',
  notification: 'bell',
  computer: 'computer',
};
function sourceTime(value: string | number) {
  return new Date(value)
    .toLocaleString(desktopLanguage(), {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    .replaceAll('/', '-');
}

function notificationDeviceState(desktop?: DesktopStatus) {
  const collector = desktop?.collector;
  return !desktop
    ? 'unknown'
    : desktop.notificationDatabase === 'unsupportedSchema'
      ? 'unsupported'
      : desktop.notificationDatabase !== 'readable'
        ? 'permission'
        : collector?.state === 'running' && Date.now() - Date.parse(collector.timestamp) < 15_000
          ? 'ready'
          : 'offline';
}

export type ConnectionStatusCache = DingTalkStatusCache &
  EgoLiteStatusCache & {
    items?: ChannelConnectionView[];
    device?: { state: ReturnType<typeof notificationDeviceState>; selectedApplications: number };
  };

export function ConnectionsPanel({
  cache,
  authorization,
  connectorCli,
  session,
  plugins,
  navigate,
}: {
  cache: ConnectionStatusCache;
  authorization: ReturnType<typeof useChannelAuthorization>;
  connectorCli: ReturnType<typeof useConnectorCliStatus>;
  session: AccountSessionView;
  plugins: readonly PluginUiView[];
  navigate(pageId: string): void;
}) {
  const [items, setItems] = useState(cache.items);
  const [device, setDevice] = useState(cache.device);
  const deviceState = device?.state ?? 'unknown';
  const [selectedId, setSelectedId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState<false | 'disconnect' | 'revoke'>(
    false,
  );
  const [affectedAgents, setAffectedAgents] = useState<string[]>([]);
  const [logoutProfile, setLogoutProfile] = useState<string>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const catalog = await client.connections();
        if (stopped) return;
        cache.items = catalog.map((item) => ({
          ...item,
          presentation: localizeChannelPresentation(item.presentation, desktopLanguage()),
        }));
        setItems(cache.items);
        if (
          installedWindows() &&
          catalog.some((item) => item.pluginId === 'windows-notifications')
        ) {
          const status = JSON.parse(
            (await windowsRequest('windowsNotificationStatus', desktopIdentity() ?? ''))!,
          );
          if (stopped) return;
          cache.device = { state: status.state, selectedApplications: status.count };
          setDevice(cache.device);
        }
        if (
          nativeDesktop &&
          catalog.some((item) => item.presentation.deviceCapability === 'system-notifications')
        ) {
          const status = await notificationStatus();
          if (stopped) return;
          cache.device = {
            state: notificationDeviceState(status),
            selectedApplications: status.selectedApplications,
          };
          setDevice(cache.device);
        }
        setError('');
      } catch {
        if (!stopped) setError(t('settings.connections.couldNotLoadConnectionStatus'));
      } finally {
        if (!stopped)
          timer = setTimeout(
            () => void refresh(),
            authorization.busyId && !authorization.authorizing ? 800 : 4000,
          );
      }
    }
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [authorization.version, authorization.busyId, authorization.authorizing, revision, cache]);
  const windows = Boolean(windowsHost());
  const visibleItems = items?.filter(
    (item) => nativeDesktop || windows || item.pluginId !== 'dingtalk',
  );
  const dingTalk = useDingTalkConnection(
    cache,
    Boolean(visibleItems?.some((item) => item.pluginId === 'dingtalk')),
  );
  const canManageDingTalkAccounts =
    dingTalk.state === 'connected' || dingTalk.state === 'disconnected';
  const selected = visibleItems?.find((item) => item.connectionId === selectedId);
  const isDingTalkDetail = selected?.pluginId === 'dingtalk';
  const awaitingAuthorization =
    selected &&
    !selected.presentation.deviceCapability &&
    authorization.busyId === selected.connectionId;
  const isFeishuDetail = selected?.pluginId === 'feishu';
  const showingProgress = Boolean(
    (isFeishuDetail && awaitingAuthorization) ||
      (isDingTalkDetail && dingTalk.state === 'connecting'),
  );
  const selectedError = authorization.errorId === selectedId ? authorization.error : '';
  const detailScroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showingProgress) detailScroll.current?.scrollTo({ top: 0 });
  }, [showingProgress, selectedId]);
  const account = selected?.account;
  const detailTabs = composePluginUi(
    'connections.detail.' + (selected?.pluginId ?? ''),
    'slot',
    [{ id: 'core.connection', label: t('settings.connections.details'), order: 0 }],
    plugins,
    desktopLanguage(),
  );
  const picker = notificationSourcePicker();
  const windowsDevice = (item: ChannelConnectionView) => item.pluginId === picker?.pluginId;
  const localDevice = (item: ChannelConnectionView) =>
    nativeDesktop && item.presentation.deviceCapability === 'system-notifications';
  const needsPermission = (item: ChannelConnectionView) =>
    localDevice(item) && deviceState === 'permission';
  const signedIn = (item: ChannelConnectionView) =>
    (item.pluginId === 'dingtalk' ? dingTalk.state : item.state) === 'connected';
  const connected = (item: ChannelConnectionView) =>
    signedIn(item) &&
    (!(localDevice(item) || windowsDevice(item)) ||
      (device?.state === 'ready' && device.selectedApplications > 0));
  const canDisconnect =
    selected && (windowsDevice(selected) ? signedIn(selected) : connected(selected));
  const label = (item: ChannelConnectionView) => {
    if (item.pluginId === 'dingtalk') return dingTalk.statusLabel;
    if (authorization.busyId === item.connectionId) return t('settings.connections.connecting');
    if (authorization.continueId === item.connectionId && !signedIn(item))
      return t('settings.connections.continueAuthorization');
    if (localDevice(item) || (windowsDevice(item) && signedIn(item))) {
      if (deviceState === 'unsupported') return t('settings.connections.unsupported');
      if (deviceState === 'permission') return t('settings.connections.permissionCheckNeeded');
      if (deviceState === 'unknown') return t('settings.connections.checking');
      if (device?.selectedApplications === 0) return t('settings.connections.chooseAnApp');
      if (item.state === 'connected' && deviceState === 'offline')
        return t('settings.connections.waitingForCollection');
    }
    return item.state === 'connected'
      ? t('settings.connections.connected')
      : item.state === 'reauthorization_required'
        ? t('settings.connections.reconnectRequired')
        : item.state === 'connecting'
          ? t('settings.connections.connecting')
          : t('settings.connections.disconnected');
  };
  async function connect(item: ChannelConnectionView) {
    setSelectedId(item.connectionId);
    if (item.pluginId === 'dingtalk') {
      if (dingTalk.state === 'unknown') await dingTalk.refresh();
      else if (dingTalk.state === 'disconnected' && !dingTalk.accounts.length)
        await dingTalk.runAction('dingtalkConnect');
      return;
    }
    if (item.presentation.deviceCapability && !windowsDevice(item)) {
      if (!nativeDesktop || deviceState === 'unsupported' || deviceState === 'unknown') return;
      if (needsPermission(item)) {
        await openNotificationPermissions();
        return;
      }
    }
    await authorization.begin(item);
  }
  async function confirmRevoke(item: ChannelConnectionView) {
    setBusy(true);
    try {
      const { items: agents } = await client.agents();
      setAffectedAgents(
        agents
          .filter((a) => item.sharedAuthorizationAgentIds?.includes(a.agentId))
          .map((a) => a.name),
      );
      setConfirmDisconnect('revoke');
    } catch (error) {
      setError(failure(error));
    } finally {
      setBusy(false);
    }
  }
  async function disconnect(item: ChannelConnectionView) {
    setBusy(true);
    setError('');
    authorization.clearError();
    try {
      await client.disconnectChannel(
        item.connectionId,
        confirmDisconnect === 'disconnect' && item.sharedAuthorizationAgentIds !== undefined,
      );
      setConfirmDisconnect(false);
      setRevision((value) => value + 1);
    } catch (error) {
      setError(failure(error));
    } finally {
      setBusy(false);
    }
  }
  const close = () => {
    setSelectedId('');
    setLogoutProfile(undefined);
    setConfirmDisconnect(false);
  };
  const logo = (item: ChannelConnectionView) => (
    <span className="channel-logo">
      <img src={item.presentation.logo} alt="" />
    </span>
  );
  const connectLabel = (item: ChannelConnectionView) =>
    item.pluginId === 'dingtalk' && dingTalk.state !== 'disconnected'
      ? dingTalk.state === 'unknown'
        ? t('settings.dingtalk.checkAgain')
        : dingTalk.statusLabel
      : authorization.busyId === item.connectionId
        ? t('settings.connections.connecting')
        : authorization.continueId === item.connectionId
          ? t('settings.connections.continueAuthorization')
          : item.state === 'reauthorization_required'
            ? t('settings.connections.signInAgain')
            : item.lastError === 'unavailable'
              ? t('settings.connections.retryConnection')
              : t('settings.connections.connect');
  const connectButton = (item: ChannelConnectionView) => (
    <button
      className="channel-connect"
      disabled={
        busy ||
        (item.pluginId === 'dingtalk' && ['connecting', 'checking'].includes(dingTalk.state)) ||
        Boolean(authorization.busyId) ||
        (Boolean(item.presentation.deviceCapability) &&
          !windowsDevice(item) &&
          (!nativeDesktop || deviceState === 'unsupported' || deviceState === 'unknown'))
      }
      onClick={() => void connect(item).catch((error) => setError(failure(error)))}
      aria-label={`${connectLabel(item)} ${item.presentation.name}`}
    >
      {connectLabel(item)}
    </button>
  );
  return (
    <section className="page channel-page grouped-settings">
      {items && (
        <SettingsListCount>
          {t('settings.connections.connectedCount', {
            count: visibleItems?.filter(connected).length ?? 0,
          })}
        </SettingsListCount>
      )}
      {(error || authorization.error) && (
        <p className="ingestion-error" role="alert">
          {error || authorization.error}
        </p>
      )}
      {!items && !error && (
        <p className="page-description">{t('settings.connections.loadingConnectionStatus')}</p>
      )}
      {visibleItems?.length === 0 && !nativeDesktop && !windowsHost() && (
        <p className="page-description">{t('settings.connections.noAppsAreAvailableTo')}</p>
      )}
      <div className="settings-group connection-list">
        {visibleItems?.map((item) => (
          <SettingsListRow
            key={item.connectionId}
            name={
              <>
                {item.presentation.name}
                {presentation &&
                  item.pluginId === presentation.channelId &&
                  connectorCli.needsAttention && (
                    <span
                      className="unread-dot connector-status-dot"
                      role="img"
                      aria-label={presentation.cliAttention(setupHost())}
                    />
                  )}
              </>
            }
            logo={item.presentation.logo}
            description={item.presentation.description}
            ready={connected(item)}
            status={label(item)}
            action={(!signedIn(item) || needsPermission(item)) && connectButton(item)}
            onOpen={() => {
              setSelectedId(item.connectionId);
              setConfirmDisconnect(false);
            }}
          />
        ))}
        {(nativeDesktop || installedWindows()) && <EgoLiteInstall cache={cache} />}
        {windowsHost() && !installedWindows() && <WindowsEgoLiteNotice />}
      </div>
      <ComputerUseAccessPanel />
      <OverlayPresence>
        {selected && (
          <Drawer
            title={t('settings.connections.connectionDetails')}
            onClose={close}
            className="channel-drawer"
          >
            <div className="channel-detail-scroll" ref={detailScroll}>
              <div className="channel-detail-identity">
                {logo(selected)}
                <div>
                  <h2>{selected.presentation.name}</h2>
                  <span className={`channel-status ${connected(selected) ? 'connected' : ''}`}>
                    <i />
                    {label(selected)}
                  </span>
                </div>
              </div>
              <PluginTabs
                key={
                  isDingTalkDetail
                    ? JSON.stringify([selected.connectionId, dingTalk.accounts.map((a) => a.id)])
                    : selected.connectionId
                }
                notice={
                  isDingTalkDetail
                    ? dingTalk.feedback
                    : isFeishuDetail && (
                        <>
                          {awaitingAuthorization && authorization.startedAt !== undefined && (
                            <ConnectionProgress
                              label={
                                authorization.authorizing
                                  ? t('settings.feishu.authorizing')
                                  : selected.preparation?.phase === 'downloading'
                                    ? t('settings.feishu.downloading')
                                    : selected.preparation?.phase === 'installing'
                                      ? t('settings.feishu.installing')
                                      : t('settings.feishu.preparing')
                              }
                              startedAt={authorization.startedAt}
                              percent={
                                !authorization.authorizing &&
                                selected.preparation?.phase === 'downloading'
                                  ? selected.preparation.percent
                                  : undefined
                              }
                              onCancel={authorization.cancel}
                              cancelling={authorization.cancelling}
                            />
                          )}
                          {selectedError && (
                            <ConnectionFailure
                              message={selectedError}
                              retry={
                                !authorization.busyId ? () => void connect(selected) : undefined
                              }
                            />
                          )}
                        </>
                      )
                }
                {...detailTabs}
                session={session}
                navigate={navigate}
                connectionId={selected.connectionId}
                unavailableContent={
                  presentation &&
                  selected.pluginId === presentation.channelId &&
                  selected.state !== 'connected' ? (
                    <p role="status">
                      {presentation.connectionFailure(
                        selected,
                        authorization.busyId === selected.connectionId,
                        setupHost(),
                      )}
                    </p>
                  ) : undefined
                }
              >
                <p>{selected.presentation.summary}</p>
                {picker && selected.pluginId === picker.pluginId && signedIn(selected) && (
                  <section>
                    <button
                      type="button"
                      onClick={() => {
                        void picker
                          .open()
                          .then(() => setRevision((value) => value + 1))
                          .catch(() =>
                            setError(t('settings.connections.couldNotLoadConnectionStatus')),
                          );
                      }}
                    >
                      {t('settings.windowsNotifications.sources')}
                    </button>
                    <p role="status">
                      {device?.state === 'permission'
                        ? t('settings.windowsNotifications.permission')
                        : t('settings.windowsNotifications.selected', {
                            count: device?.selectedApplications ?? 0,
                          })}
                    </p>
                  </section>
                )}
                {localDevice(selected) && (
                  <NotificationApplicationList
                    onSaved={(count) => {
                      if (cache.device) {
                        cache.device = { ...cache.device, selectedApplications: count };
                        setDevice(cache.device);
                      }
                      setRevision((value) => value + 1);
                    }}
                  />
                )}
                {isDingTalkDetail &&
                  dingTalk.state === 'disconnected' &&
                  !dingTalk.accounts.length && <p>{t('settings.dingtalk.description')}</p>}
                {isDingTalkDetail && dingTalk.accounts.length > 0 && (
                  <section>
                    <h3>{t('settings.connections.connectAccount')}</h3>
                    {dingTalk.accounts.map((a) => (
                      <div className="channel-account dingtalk-account" key={a.id}>
                        <span>
                          {t('settings.dingtalk.accountWithOrganization', {
                            account: a.accountName || a.userId,
                            organization:
                              a.organizationName || t('settings.dingtalk.organizationUnavailable'),
                          })}
                        </span>
                        {logoutProfile === a.id ? (
                          <div className="detail-actions">
                            <button
                              className="channel-disconnect"
                              disabled={!canManageDingTalkAccounts}
                              onClick={() => setLogoutProfile(undefined)}
                            >
                              {t('settings.connections.cancel')}
                            </button>
                            <button
                              className="channel-disconnect"
                              disabled={!canManageDingTalkAccounts}
                              onClick={() => {
                                setLogoutProfile(undefined);
                                void dingTalk.runAction('dingtalkSignOut', a.id);
                              }}
                            >
                              {t('settings.dingtalk.confirmSignOut')}
                            </button>
                          </div>
                        ) : (
                          <button
                            className="channel-disconnect"
                            disabled={!canManageDingTalkAccounts}
                            onClick={() => setLogoutProfile(a.id)}
                          >
                            {t('settings.dingtalk.revokeAuthorization')}
                          </button>
                        )}
                        <small className="dingtalk-account-expiry">
                          <span>
                            {a.authorizationExpiresAt !== undefined
                              ? t(
                                  a.authorizationExpired
                                    ? 'settings.dingtalk.expiredAt'
                                    : 'settings.dingtalk.validUntil',
                                  { time: sourceTime(a.authorizationExpiresAt) },
                                )
                              : t(
                                  a.authorizationExpired
                                    ? 'settings.dingtalk.expired'
                                    : 'settings.dingtalk.expiryUnknown',
                                )}
                          </span>
                          <IconButton
                            icon="refresh"
                            label={t('settings.dingtalk.refreshAccount')}
                            disabled={!canManageDingTalkAccounts}
                            onClick={() => void dingTalk.runAction('dingtalkRefreshAccount', a.id)}
                          />
                        </small>
                      </div>
                    ))}
                  </section>
                )}
                {!isDingTalkDetail && account && connected(selected) && (
                  <section>
                    <h3>
                      {selected.presentation.deviceCapability
                        ? t('settings.connections.connectDevice')
                        : t('settings.connections.connectAccount')}
                    </h3>
                    <div className="channel-account">
                      <span>{account}</span>
                      <Icon name="check" />
                    </div>
                  </section>
                )}
                {nativeDesktop &&
                  hasSetup(session.account.providerId) &&
                  presentation &&
                  selected.pluginId === presentation.channelId && (
                    <presentation.Cli host={setupHost()} cli={connectorCli} />
                  )}
                {isDingTalkDetail && (
                  <section>
                    <h3>{t('settings.dingtalk.connectedCli')}</h3>
                    <p>
                      {dingTalk.cli
                        ? t('settings.dingtalk.cliDisplayName') +
                          ' · ' +
                          (dingTalk.cli.version || t('settings.dingtalk.versionUnavailable'))
                        : dingTalk.state === 'disconnected'
                          ? t('settings.dingtalk.cliMissing')
                          : dingTalk.statusLabel}
                    </p>
                  </section>
                )}
                <section>
                  <h3>{t('settings.connections.informationReceived')}</h3>
                  {selected.presentation.sources.map((source) => {
                    const polling = selected.sourcePolling?.[source.id];
                    const lastSuccessAt = polling?.lastSuccessAt;
                    const lastEventAt = selected.sourceLatestEventAt?.[source.id];
                    return (
                      <div className="channel-feature channel-source" key={source.id}>
                        <Icon name={sourceIcons[source.icon]} />
                        <span>{source.name}</span>
                        {(polling || source.eventApp) && (
                          <dl className="channel-source-times">
                            {polling && (
                              <div>
                                <dt>{t('settings.connections.lastFetch')}</dt>
                                <dd>
                                  {lastSuccessAt ? (
                                    <time dateTime={lastSuccessAt} title={lastSuccessAt}>
                                      {sourceTime(lastSuccessAt)}
                                    </time>
                                  ) : (
                                    t('settings.connections.noSuccessfulFetchYet')
                                  )}
                                </dd>
                              </div>
                            )}
                            {source.eventApp && (
                              <div>
                                <dt>{t('settings.connections.latestEvent')}</dt>
                                <dd>
                                  {lastEventAt ? (
                                    <time dateTime={lastEventAt} title={lastEventAt}>
                                      {sourceTime(lastEventAt)}
                                    </time>
                                  ) : (
                                    t('settings.connections.noEventsYet')
                                  )}
                                </dd>
                              </div>
                            )}
                          </dl>
                        )}
                      </div>
                    );
                  })}
                </section>
                <section>
                  <h3>{t('settings.connections.whatHhCanDo')}</h3>
                  {selected.presentation.abilities.map((ability) => (
                    <div className="channel-feature" key={ability}>
                      <Icon name="check" />
                      <span>{ability}</span>
                    </div>
                  ))}
                </section>
                {selected.presentation.permissions.length > 0 && (
                  <section>
                    <h3>{t('settings.connections.requiredPermissions')}</h3>
                    {selected.presentation.permissions.map((permission) => (
                      <p key={permission}>{permission}</p>
                    ))}
                  </section>
                )}
                {selected.presentation.deviceCapability &&
                  !nativeDesktop &&
                  !windowsDevice(selected) && (
                    <p>{t('settings.connections.manageLocalNotificationPermissionsIn')}</p>
                  )}
                {localDevice(selected) && deviceState === 'unsupported' && (
                  <p role="status">{t('settings.connections.thisSystemUsesAnUnsupported')}</p>
                )}
                {localDevice(selected) &&
                  deviceState === 'offline' &&
                  selected.state === 'connected' && (
                    <p role="status">
                      {t('settings.connections.notificationCollectionIsInactiveReopen')}
                    </p>
                  )}
                {needsPermission(selected) && (
                  <p role="status">{t('settings.connections.couldNotReadSystemNotifications')}</p>
                )}
                {selected.lastError && (
                  <p role="status">
                    {selected.lastError === 'insufficient_scope'
                      ? t('settings.connections.missingPermissionSources', {
                          sources: selected.presentation.sources
                            .filter(
                              (source) =>
                                !selected.missingPermissionSources?.length ||
                                selected.missingPermissionSources.includes(source.id),
                            )
                            .map((source) => source.name)
                            .join(' / '),
                        })
                      : selected.state === 'reauthorization_required'
                        ? t('settings.connections.authorizationExpiredReconnectToContinue')
                        : t('settings.connections.theLatestSyncDidNot')}
                  </p>
                )}
                {(error || (!isFeishuDetail && selectedError)) && (
                  <p role="alert">{error || selectedError}</p>
                )}
              </PluginTabs>
            </div>
            <footer className="channel-detail-footer" hidden={showingProgress}>
              {showingProgress ? null : awaitingAuthorization ? (
                <button disabled={authorization.cancelling} onClick={authorization.cancel}>
                  {t(
                    authorization.cancelling
                      ? 'settings.connections.cancelling'
                      : 'settings.connections.cancelConnection',
                  )}
                </button>
              ) : isDingTalkDetail && dingTalk.accounts.length > 0 ? (
                <button
                  disabled={!canManageDingTalkAccounts}
                  onClick={() => {
                    setLogoutProfile(undefined);
                    void dingTalk.runAction('dingtalkAddAccount');
                  }}
                >
                  {t('settings.dingtalk.addAccount')}
                </button>
              ) : confirmDisconnect && canDisconnect ? (
                <div>
                  <p>
                    {confirmDisconnect === 'revoke'
                      ? t('settings.connections.revokeAffectsAccount')
                      : t('settings.connections.disconnectingStopsHhFromReceiving')}
                  </p>
                  {confirmDisconnect === 'revoke' && affectedAgents.length > 0 && (
                    <p>{new Intl.ListFormat(desktopLanguage()).format(affectedAgents)}</p>
                  )}
                  <div className="detail-actions">
                    <button disabled={busy} onClick={() => setConfirmDisconnect(false)}>
                      {t('settings.connections.cancel')}
                    </button>
                    <button disabled={busy} onClick={() => void disconnect(selected)}>
                      {t(
                        confirmDisconnect === 'revoke'
                          ? 'settings.connections.revokeAuthorization'
                          : 'settings.connections.confirmDisconnection',
                      )}
                    </button>
                  </div>
                </div>
              ) : canDisconnect ? (
                <button
                  onClick={() => setConfirmDisconnect('disconnect')}
                  disabled={busy || Boolean(authorization.busyId)}
                >
                  {t('settings.connections.disconnect')}
                </button>
              ) : (
                connectButton(selected)
              )}
              {!confirmDisconnect &&
                !awaitingAuthorization &&
                connected(selected) &&
                selected.sharedAuthorizationAgentIds !== undefined && (
                  <button
                    disabled={busy || Boolean(authorization.busyId)}
                    onClick={() => void confirmRevoke(selected)}
                  >
                    {t('settings.connections.revokeAuthorization')}
                  </button>
                )}
            </footer>
          </Drawer>
        )}
      </OverlayPresence>
    </section>
  );
}
