import { useState } from 'react';
import { desktopBridge, windowsRequest } from '../host/desktop-bridge.js';
import { t } from '../i18n/locale.js';

type State = {
  active?: { id: string; version: string };
  personal: boolean;
  previous?: { version: string };
};
export function OrganizationManager() {
  const [state, setState] = useState<State>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  if (typeof window === 'undefined' || !window.__hhOrganizationManager) return null;
  async function request(
    action: 'status' | 'install' | 'personal' | 'enable' | 'rollback' | 'uninstall',
  ) {
    setBusy(true);
    setMessage('');
    try {
      const bridge = desktopBridge();
      const result = bridge
        ? await bridge.postMessage({ method: 'organization', action })
        : JSON.parse((await windowsRequest('organization', action)) ?? 'null');
      if (result) {
        setState(result);
        if (action !== 'status') setMessage(t('organization.restart'));
      }
    } catch {
      setMessage(t('organization.failed'));
    } finally {
      setBusy(false);
    }
  }
  const button = (action: Parameters<typeof request>[0], label: string) => (
    <button
      type="button"
      className="settings-row-action"
      disabled={busy}
      onClick={() => void request(action)}
    >
      {label}
    </button>
  );
  return (
    <div
      style={{
        display: 'flex',
        gap: 8,
        alignItems: 'center',
        flexWrap: 'wrap',
        position: 'relative',
        zIndex: 1,
      }}
    >
      {button('status', t('organization.title'))}
      {state && (
        <>
          {state.active && (
            <span>
              {state.active.id} · {state.active.version}
            </span>
          )}
          {button('install', t(state.active ? 'organization.upgrade' : 'organization.install'))}
          {state.active && (
            <>
              {state.personal
                ? button('enable', t('organization.enable'))
                : button('personal', t('organization.personal'))}
              {state.previous &&
                button('rollback', t('organization.rollback') + ' ' + state.previous.version)}
              {button('uninstall', t('organization.uninstall'))}
            </>
          )}
        </>
      )}
      {message && <span role="status">{message}</span>}
    </div>
  );
}
