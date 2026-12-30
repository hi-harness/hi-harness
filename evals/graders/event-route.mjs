export function grade({ evaluation, deliveries, requestId }, { unitId, predicate }) {
  if (predicate === 'selected') {
    const choices = evaluation.decisions.filter((d) => d.target.id === unitId);
    if (choices.length !== 1) return { observed: null, reason: 'missing_or_ambiguous_candidate' };
    return { observed: choices[0].tag === 'do', evidence: ['/evaluation/decisions'] };
  }
  if (predicate === 'accepted') {
    const receipts = deliveries.filter(
      (d) => d.target === unitId && d.requests.includes(requestId),
    );
    return {
      observed: receipts.length > 0,
      duplicates: Math.max(0, receipts.length - 1),
      evidence: ['/deliveries', '/requestId'],
    };
  }
}
export const revision = 1;
