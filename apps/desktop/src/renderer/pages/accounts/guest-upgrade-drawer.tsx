import { useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../../i18n/locale.js';
import { Drawer, SettingsDetailContext } from '../../ui/components.js';
import { LoadingLabel } from '../../ui/loading.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { AccountForm } from './account-form.js';
import { changeIdentity, useAccountLoginOptions } from './accounts.js';

type ConnectorPage = 'hub-connector:configure' | 'direct-lan-connector:configure';
export function isConnectorPage(page: string): page is ConnectorPage {
  return page === 'hub-connector:configure' || page === 'direct-lan-connector:configure';
}

interface GuestUpgradeProps {
  onClose(): void;
  returnPage: 'devices' | ConnectorPage;
}

export function GuestUpgradeDialog({ open, ...props }: GuestUpgradeProps & { open: boolean }) {
  return createPortal(
    <SettingsDetailContext.Provider value={null}>
      <OverlayPresence>{open && <GuestUpgradeDrawer {...props} />}</OverlayPresence>
    </SettingsDetailContext.Provider>,
    document.body,
  );
}

function GuestUpgradeDrawer({ onClose, returnPage }: GuestUpgradeProps) {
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
              returnHash: '#' + returnPage,
            })
          }
          onBusyChange={setBusy}
          onSubmit={({ action, input }) =>
            changeIdentity(action, input, false, {
              skipOnboarding: true,
              returnHash: '#' + returnPage,
            })
          }
        >
          {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
        </AccountForm>
      )}
    </Drawer>
  );
}
