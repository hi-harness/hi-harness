import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';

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
