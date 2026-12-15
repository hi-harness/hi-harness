import { createMemoryClient } from '../../packages/client-sdk/dist/index.js';
import { transport } from './transport.mjs';
export function memory(handle) {
  return createMemoryClient(transport(handle));
}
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
