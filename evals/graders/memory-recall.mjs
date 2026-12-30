export const revision = 1;
export function grade({ ids }, { unitId, predicate }, { k }) {
  if (predicate !== 'top' + k) return;
  return { observed: ids.slice(0, k).includes(unitId), evidence: ['/ids', '/requestId'] };
}
