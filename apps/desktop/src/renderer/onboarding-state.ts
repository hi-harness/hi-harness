import { dataScopeKey, type AccountSessionView } from '@hh/contracts';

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
