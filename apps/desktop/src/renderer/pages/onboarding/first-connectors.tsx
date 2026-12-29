import { useState } from 'react';
import type { AccountSessionView } from '@hi-harness/contracts';
import type { DesktopPresentation } from '../../../setup-api.js';
import { presentation, setupHost } from '../../app/desktop-presentation.js';
import { t } from '../../i18n/locale.js';
import { ConnectionDialog } from '../connections/connection-dialog.js';
import {
  type ConnectionStatusCache,
  ConnectionsPanel,
  useChannelAuthorization,
  useConnectorCliStatus,
} from '../connections/connections.js';
import { usePluginUi } from '../plugins/plugin-ui.js';
import { needsConnectionSetup } from './onboarding-state.js';

export function FirstConnectors({
  session,
  ...props
}: Omit<React.ComponentProps<DesktopPresentation['Connectors']>, 'host'> & {
  session: AccountSessionView;
}) {
  const authorization = useChannelAuthorization();
  const plugins = usePluginUi();
  const connectorCli = useConnectorCliStatus(undefined);
  const [detail, setDetail] = useState<{ connectionId: string; cache: ConnectionStatusCache }>();
  const [revision, refresh] = useState(0);
  if (!presentation) return null;
  const { channelId, Connectors } = presentation;
  function close() {
    setDetail(undefined);
    refresh((version) => version + 1);
  }
  return (
    <>
      <Connectors
        {...props}
        host={{
          ...setupHost(),
          useChannelAuthorization: () => ({
            busyId: authorization.busyId,
            error: authorization.error,
            version: authorization.version + revision,
            async begin(item) {
              if (!needsConnectionSetup(item, channelId, plugins)) return authorization.begin(item);
              authorization.clearError();
              authorization.dismissResult();
              setDetail({ connectionId: item.connectionId, cache: {} });
            },
          }),
        }}
      />
      {detail &&
        (plugins.revision ? (
          <ConnectionsPanel
            cache={detail.cache}
            detailOnly={{ connectionId: detail.connectionId, onClose: close }}
            session={session}
            plugins={plugins.items}
            authorization={authorization}
            connectorCli={connectorCli}
            navigate={(page) => {
              location.hash = '#' + page;
            }}
          />
        ) : (
          <ConnectionDialog title={t('settings.nav.connections')} onClose={close}>
            <p role="status">
              {plugins.error || t('settings.connections.loadingConnectionStatus')}
            </p>
          </ConnectionDialog>
        ))}
    </>
  );
}
