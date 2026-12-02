import { assertDataScope, type DataScope } from '@hh/contracts';

export function scopeValues(scope: DataScope): [string, string, string] {
  assertDataScope(scope);
  return [scope.tenantId, scope.accountId, scope.agentId];
}
