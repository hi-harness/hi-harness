import type { AccountScope, DataScope } from './common.js';
import { ApplicationError } from './errors.js';

export function assertAccountScope(scope: AccountScope): void {
  if (
    !scope ||
    [scope.tenantId, scope.accountId].some(
      (part) => typeof part !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(part),
    )
  )
    throw new ApplicationError('forbidden', 'A trusted account scope is required');
}
export function assertDataScope(scope: DataScope): void {
  assertAccountScope(scope);
  if (typeof scope.agentId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(scope.agentId))
    throw new ApplicationError('forbidden', 'A trusted agent scope is required');
}
export function dataScopeKey(scope: DataScope): string {
  assertDataScope(scope);
  return JSON.stringify([scope.tenantId, scope.accountId, scope.agentId]);
}
