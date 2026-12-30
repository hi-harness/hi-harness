import { memory, recordRecall } from './memory.mjs';
export async function execute(handle, input, { trace }) {
  const result = await memory(handle).recall(input);
  recordRecall(trace, result, 'gateway');
  return {
    observation: {
      ids: result.items.map((item) => item.memoryId),
      mode: result.mode,
      partial: result.partial,
      channels: result.channels,
      rerank: result.rerank,
      reason: result.partial ? (result.rerank?.reason ?? 'partial_recall') : undefined,
      complete: result.partial === false,
      requestId: result.requestId,
    },
  };
}
