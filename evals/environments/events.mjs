import { openSqliteStorage } from '@hi-harness/storage-sqlite';

export async function open({ snapshot, mergeWindowMs }, { directory, trialId }) {
  const storage = await openSqliteStorage({ dataRoot: directory });
  return {
    storage,
    snapshot,
    mergeWindowMs,
    context: {
      scope: { tenantId: 'eval', accountId: trialId, agentId: 'default' },
      principalId: 'fixture',
      requestId: trialId,
      traceId: trialId,
    },
    close: () => storage.close(),
  };
}
