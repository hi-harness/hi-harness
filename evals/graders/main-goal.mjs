export function grade({ goals, status, onTime }, check, { title }) {
  const found = goals.some((g) => g.title === title);
  if (check.predicate === 'created') return { observed: found, evidence: ['/goals'] };
  if (check.predicate === 'completed')
    return {
      observed: found && goals.length === 1 && status === 'succeeded' && onTime,
      evidence: ['/goals', '/runId', '/status', '/latencyMs'],
    };
}
export const revision = 1;
