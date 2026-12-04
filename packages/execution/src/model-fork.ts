import type { StorageService } from '@hh/storage';
import type { RequestContext } from '@hh/contracts';
const modelForks = 'codex-sidechat-model-forks';
export async function rememberCodexModelFork(
  storage: StorageService,
  context: RequestContext,
  rootId: string,
  forkId: string,
) {
  await storage.transaction(context, async (tx) => {
    const rootKey = 'root:' + rootId;
    const previous = await tx.get(modelForks, rootKey, 'conversations');
    await tx.put(
      modelForks,
      { id: forkId, value: rootId, expectedRevision: null },
      'conversations',
    );
    await tx.put(
      modelForks,
      {
        id: rootKey,
        value: forkId,
        expectedRevision: previous?.revision ?? null,
      },
      'conversations',
    );
    if (!(await tx.get(modelForks, 'enabled', 'conversations')))
      await tx.put(
        modelForks,
        { id: 'enabled', value: true, expectedRevision: null },
        'conversations',
      );
  });
}
