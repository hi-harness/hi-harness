export function grade({ goals, goalId, onTime }, check, { title, description }) {
  const match = goals.find((g) => g.goalId === goalId);
  if (check.predicate === 'created')
    return { observed: Boolean(match), evidence: ['/goalId', '/goals'] };
  if (check.predicate === 'visible')
    return {
      observed:
        onTime && goals.length === 1 && match?.title === title && match.description === description,
      evidence: ['/goals', '/latencyMs'],
    };
}
export const revision = 1;
