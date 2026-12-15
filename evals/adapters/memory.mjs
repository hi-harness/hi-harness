import { createMemoryClient } from '@hi-harness/client-sdk';
import { transport } from './transport.mjs';
export function memory(handle) {
  return createMemoryClient(transport(handle));
}
/** @returns {import('@hi-harness/contracts').UpsertMemoryInput} */
export function document({ id, content }) {
  return {
    memoryId: id,
    operationId: 'write-' + id,
    expectedRevision: null,
    content,
    format: 'markdown',
    source: { kind: 'document', id },
    buildGraph: false,
  };
}

export function recordRecall(trace, result, source) {
  const common = { stage: 'memory-recall', requestId: result.requestId, source };
  for (const [mode, { state, candidateCount }] of Object.entries(result.channels))
    trace('memory.channel', { ...common, mode, state, candidateCount });
  if (result.rerank)
    trace('memory.rerank', { ...common, state: result.rerank.state, reason: result.rerank.reason });
  result.items.forEach(({ memoryId }, i) =>
    trace('memory.ranked', { ...common, rank: i + 1, memoryId }),
  );
  trace('memory.recalled', { ...common, partial: result.partial, count: result.items.length });
}
