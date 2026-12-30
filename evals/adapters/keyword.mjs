import { recordRecall } from './memory.mjs';
export async function execute({ service, context }, input, { trace }) {
  const result = await service.recall(context, { ...input, rerank: false });
  recordRecall(trace, result, 'keyword-only');
  return {
    observation: {
      ids: result.items.map((item) => item.memoryId),
      channels: result.channels,
      complete: !result.partial && result.channels.keyword.state === 'used',
      requestId: result.requestId,
    },
    usage: { operations: [], complete: true },
  };
}
