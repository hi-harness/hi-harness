import type { DesktopPresentation, DesktopSetupHost } from '../../setup-api.js';
import { desktopLanguage } from '../i18n/locale.js';
import { client } from '../host/chat-client.js';
import { installedWindows, windowsHost } from '../host/desktop-bridge.js';
import { WindowsEgoLiteNotice, EgoLiteInstall } from '../pages/harnesses/ego-lite-install.js';
import { PetAvatar } from '../pages/pets/pet-avatar.js';
import { Icon } from '../ui/components.js';
import { LoadingLabel } from '../ui/loading.js';
import {
  nativeDesktop,
  notificationStatus,
  notificationSourcePicker,
  openNotificationPermissions,
} from '../host/native-channels.js';
import { useChannelAuthorization } from '../pages/connections/channel-authorization.js';
import { useLaunchContent } from './launch-content.js';
import { OrganizationManager } from './organization-manager.js';
import { presentation } from './default-presentation.js';

export function setupHost(): DesktopSetupHost {
  return {
    nativeDesktop,
    notificationSourcePicker: notificationSourcePicker(),
    windowsHost: Boolean(windowsHost()),
    desktopLanguage,
    connections: () => client.connections(),
    EgoLiteInstall: windowsHost() && !installedWindows() ? WindowsEgoLiteNotice : EgoLiteInstall,
    PetAvatar,
    Icon,
    LoadingLabel,
    notificationStatus,
    openNotificationPermissions,
    useChannelAuthorization,
    useLaunchContent,
  };
}
export function hasSetup(providerId?: string | null) {
  return Boolean(presentation && providerId === presentation.providerId);
}
export { presentation };
export function FirstLogin(
  props: Omit<React.ComponentProps<DesktopPresentation['Login']>, 'host'>,
) {
  return presentation ? (
    <presentation.Login
      {...props}
      tools={
        <>
          {props.tools}
          <OrganizationManager />
        </>
      }
      host={setupHost()}
    />
  ) : null;
}
export function FirstRunFrame(
  props: Omit<React.ComponentProps<DesktopPresentation['Frame']>, 'host'>,
) {
  return presentation ? <presentation.Frame {...props} host={setupHost()} /> : null;
}
export function FirstConnectors(
  props: Omit<React.ComponentProps<DesktopPresentation['Connectors']>, 'host'>,
) {
  return presentation ? <presentation.Connectors {...props} host={setupHost()} /> : null;
}
