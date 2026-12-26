import { useState, useRef } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { createPortal } from 'react-dom';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { runtimeConnection } from '../../host/chat-client.js';
import { selectGateway, type useGateway } from '../../host/gateway-state.js';
import { t } from '../../i18n/locale.js';
export function errorLabel(code: string | undefined): string {
  switch (code) {
    case 'timeout':
      return t('settings.gateways.timeout');
    case 'invalid_protocol':
      return t('settings.gateways.protocol');
    case 'sync_failed':
      return t('settings.gateways.sync');
    case 'invalid_gateway_url':
      return t('settings.gateways.errorInvalidUrl');
    case 'invalid_token':
      return t('settings.gateways.errorInvalidToken');
    case 'unauthenticated':
      return t('settings.gateways.errorUnauthenticated');
    case 'unreachable':
      return t('settings.gateways.errorUnreachable');
    case 'cannot_delete_active':
      return t('settings.gateways.errorCannotDeleteActive');
    case 'gateway_store_corrupt':
      return t('settings.gateways.errorStoreCorrupt');
    default:
      return t('settings.gateways.errorGeneric');
  }
}

export function GatewayTransition() {
  return createPortal(
    <div className="gateway-transition" role="status">
      {t('settings.gateways.relaunching')}
    </div>,
    document.body,
  );
}
export function GatewaySwitcher({
  gateway,
  hasDraft,
  manage,
}: {
  hasDraft: () => boolean;
  gateway: ReturnType<typeof useGateway>;
  manage: (add: boolean) => void;
}) {
  const { list, offline, online, latency, syncLatency, retry } = gateway;
  const guard = useGatewayDraftGuard(hasDraft);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState('');
  if (!desktopBridge()) return null;
  const title =
    list && !gateway.remote
      ? t('settings.gateways.local')
      : list
        ? t('settings.gateways.remote') + ' · ' + list.activeName
        : 'Gateway';
  const state = offline ? 'offline' : online ? 'online' : 'syncing';
  const stateText = t(
    offline
      ? 'settings.gateways.offline'
      : online
        ? 'settings.gateways.online'
        : 'settings.gateways.syncing',
  );
  const timing = online
    ? [
        syncLatency !== undefined ? 'WS ' + syncLatency + ' ms' : null,
        latency !== undefined ? 'HTTP ' + latency + ' ms' : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  async function connect(id: string) {
    if (!list || busy) return;
    setBusy(true);
    setError('');
    try {
      if (!(await selectGateway(id, list, guard.allowRestart))) {
        setBusy(false);
        return;
      }
      setSwitching(true);
    } catch (err) {
      setError(errorLabel(err instanceof Error ? err.message : undefined));
      setBusy(false);
    }
  }
  return (
    <Popover.Root
      open={open}
      onOpenChange={(value) => {
        if (!busy) {
          setOpen(value);
          setError('');
        }
      }}
    >
      <Popover.Trigger asChild>
        <button
          className="gateway-pill"
          data-state-link={state}
          aria-label={'Gateway · ' + title + ' · ' + stateText}
          title={[list?.activeUrl, timing].filter(Boolean).join(' · ')}
        >
          <span className="gateway-dot" />
          <strong>{title}</strong>
          <span>{stateText}</span>
          {online && syncLatency !== undefined && <small>WS {syncLatency} ms</small>}
          <span aria-hidden>⌄</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="gateway-menu"
          align="end"
          sideOffset={7}
          collisionPadding={12}
          aria-label={t('settings.nav.gateways')}
        >
          <div className="gateway-menu-heading">
            <strong>{t('settings.nav.gateways')}</strong>
            <button
              disabled={busy}
              onClick={() => {
                retry();
                if (!online) runtimeConnection.reconnect();
              }}
            >
              {t(online ? 'settings.gateways.refresh' : 'desktop.chat.reconnect')}
            </button>
          </div>
          {timing && <small>{timing}</small>}
          {!list && <p>{t('settings.gateways.errorGeneric')}</p>}
          {list &&
            [
              ...(list.hasLocalRuntime
                ? [
                    {
                      id: 'local',
                      name: t('settings.gateways.localName'),
                      url: t('settings.gateways.localDescription'),
                    },
                  ]
                : []),
              ...list.items,
            ].map((item) => (
              <button
                key={item.id}
                aria-current={item.id === list.activeId}
                disabled={busy || item.id === list.activeId}
                onClick={() => void connect(item.id)}
              >
                <span>
                  <strong>{item.name}</strong>
                  <small>{item.url}</small>
                </span>
                {item.id === list.activeId ? '✓' : t('settings.gateways.switch')}
              </button>
            ))}
          {guard.dialog}
          {busy && <p role="status">{t('settings.gateways.testing')}</p>}
          {error && <p role="alert">{error}</p>}
          <div className="gateway-menu-footer">
            {[true, false].map((add) => (
              <button
                key={String(add)}
                disabled={busy}
                onClick={() => {
                  setOpen(false);
                  manage(add);
                }}
              >
                {t(add ? 'settings.gateways.addTitle' : 'settings.gateways.manage')}
              </button>
            ))}
          </div>
        </Popover.Content>
      </Popover.Portal>
      {switching && <GatewayTransition />}
    </Popover.Root>
  );
}

export function useGatewayDraftGuard(hasDraft?: () => boolean) {
  const dialog = useRef<HTMLDialogElement>(null);
  function allowRestart() {
    if (!hasDraft?.()) return Promise.resolve(true);
    const node = dialog.current;
    if (!node || node.open) return Promise.resolve(false);
    node.returnValue = '';
    return new Promise<boolean>((resolve) => {
      node.addEventListener('close', () => resolve(node.returnValue === 'switch'), { once: true });
      node.showModal();
    });
  }
  return {
    allowRestart,
    dialog: hasDraft && (
      <dialog ref={dialog} className="gateway-draft" aria-label={t('settings.gateways.switch')}>
        <p>{t('settings.gateways.draft')}</p>
        <form method="dialog">
          <button className="pill" value="cancel">
            {t('desktop.action.cancel')}
          </button>
          <button className="pill primary" value="switch">
            {t('settings.gateways.switch')}
          </button>
        </form>
      </dialog>
    ),
  };
}
