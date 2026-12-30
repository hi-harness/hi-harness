export const revision = 1;
export function grade({ items }, { unitId, predicate }) {
  if (predicate !== 'projected') return;
  const matches = items.filter((i) => i.key === 'result:' + unitId && i.systemNotification);
  return {
    observed: matches.length > 0,
    duplicates: Math.max(0, matches.length - 1),
    evidence: ['/items'],
  };
}
