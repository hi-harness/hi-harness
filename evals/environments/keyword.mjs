import { createMemoryService, parseMemoryConfiguration } from '../../packages/memory/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { document } from '../adapters/memory.mjs';

export async function open({ notes }, { directory, trialId }) {
  const storage = await openSqliteStorage({ dataRoot: directory });
  const context = {
    scope: { tenantId: 'eval', accountId: trialId, agentId: 'default' },
    principalId: 'fixture',
    requestId: trialId,
    traceId: trialId,
  };
  let service;
  async function close() {
    try {
      await service?.close();
    } finally {
      await storage.close();
    }
  }
  try {
    service = await createMemoryService({
      storage: storage.memory.documents,
      config: parseMemoryConfiguration({ graph: { enabled: false } }, directory, {}),
    });
    for (const note of notes) await service.upsert(context, document(note));
    return { service, context, close };
  } catch (error) {
    await close();
    throw error;
  }
}
