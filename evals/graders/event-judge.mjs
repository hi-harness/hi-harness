export function grade({ decisions }, { unitId, predicate }) {
  const matches = decisions.filter((d) => d.target.id === unitId);
  if (matches.length !== 1) return { observed: null, reason: 'missing_or_ambiguous_candidate' };
  return { observed: matches[0].tag === predicate, evidence: ['/decisions'] };
}
export const revision = 1;
