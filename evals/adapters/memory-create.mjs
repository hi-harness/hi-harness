import { document, memory } from './memory.mjs';
export async function execute(handle, input, { capture, trace }) {
  const client = memory(handle);
  const receipt = await client.upsert(document(input));
  trace('memory.written', {
    stage: 'memory-create',
    memoryId: receipt.memoryId,
    revision: receipt.revision,
    operationId: receipt.operationId,
    status: receipt.status,
  });
  capture({ receipt });
  const saved = await client.get(input.id);
  if (!saved || !('content' in saved)) throw Error('Missing memory document');
  trace('memory.read', {
    stage: 'memory-create',
    memoryId: saved.memoryId,
    revision: saved.revision,
  });
  return {
    observation: {
      complete: true,
      receipt,
      id: saved.memoryId,
      revision: saved.revision,
      content: saved.content,
    },
  };
}
