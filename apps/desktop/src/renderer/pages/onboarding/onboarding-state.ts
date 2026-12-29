import {
  dataScopeKey,
  type AccountSessionView,
  type ChannelApplication,
  type ChannelConnectionView,
  type PluginUiView,
} from '@hi-harness/contracts';
import { composePluginUi } from '@hi-harness/plugin-sdk/browser';

// Managed connectors and plugin configuration tabs must open before authorization.
// Never start an unconfigured channel while the plugin catalog is still loading.
export function needsConnectionSetup(
  item: ChannelConnectionView,
  primaryChannelId: string,
  plugins: { ready: boolean; items: readonly PluginUiView[] },
) {
  if (item.pluginId === primaryChannelId || item.presentation.deviceCapability) return false;
  return (
    !plugins.ready ||
    !!item.presentation.setupBeforeConnect ||
    ['manage', 'detail'].some(
      (type) =>
        composePluginUi('connections.' + type + '.' + item.pluginId, 'slot', [], plugins.items)
          .items.length > 0,
    )
  );
}

export function onboardingApplications<T extends Pick<ChannelApplication, 'pluginId'>>(
  applications: readonly T[],
  notificationPluginId?: string,
) {
  const messaging = applications.filter((app) => ['dingtalk', 'feishu'].includes(app.pluginId));
  return notificationPluginId
    ? [...applications.filter((app) => app.pluginId === notificationPluginId), ...messaging]
    : messaging;
}

export type OnboardingStage =
  | 'welcome'
  | 'agent'
  | 'access'
  | 'models'
  | 'connectors'
  | 'opening'
  | 'guide'
  | 'dismissed';
// UI progress only. Connection, runtime and Goal results are read from their own services.
export function onboardingKey(session: AccountSessionView): string {
  return (
    'hh-onboarding:' +
    dataScopeKey({
      tenantId: session.account.tenantId,
      accountId: session.account.accountId,
      agentId: session.agent.agentId,
    })
  );
}
export function readOnboarding(
  storage: Pick<Storage, 'getItem'>,
  key: string,
): OnboardingStage | undefined {
  const value = storage.getItem(key);
  if (value === 'account') return 'welcome';
  return value === 'welcome' ||
    value === 'agent' ||
    value === 'access' ||
    value === 'models' ||
    value === 'connectors' ||
    value === 'opening' ||
    value === 'guide' ||
    value === 'dismissed'
    ? value
    : undefined;
}
