import type { DesktopPresentation, DesktopSetupHost } from '../setup-api.js';
import { desktopLanguage } from './locale.js';
import { client } from './chat-client.js';
import { installedWindows, windowsHost } from './desktop-bridge.js';
import { WindowsEgoLiteNotice, EgoLiteInstall } from './ego-lite-install.js';
import { PetAvatar } from './pet-avatar.js';
import { Icon } from './components.js';
import { LoadingLabel } from './loading.js';
import {
  nativeDesktop,
  notificationStatus,
  notificationSourcePicker,
  openNotificationPermissions,
} from './native-channels.js';
import { useChannelAuthorization } from './channel-authorization.js';
import { useLaunchContent } from './launch-content.js';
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
  return presentation ? <presentation.Login {...props} host={setupHost()} /> : null;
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
