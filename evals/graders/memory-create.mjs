export const revision = 1;
export function grade({ receipt, id, revision, content }, { unitId, predicate }, { text }) {
  if (predicate !== 'persisted') return;
  return {
    observed:
      receipt.status === 'accepted' &&
      receipt.memoryId === unitId &&
      id === unitId &&
      revision === receipt.revision &&
      content === text,
    evidence: ['/receipt', '/id', '/revision', '/content'],
  };
}
