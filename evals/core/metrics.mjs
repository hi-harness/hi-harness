// A missing usage field is not evidence of a zero-cost request.
export function cost(usage) {
  const calls = new Set(),
    operations = new Set();
  let knownTokens = 0;
  let tokensComplete = usage?.complete === true && Array.isArray(usage.operations),
    callsComplete = tokensComplete;
  const add = (value) => {
    if ([value?.inputTokens, value?.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0))
      knownTokens += value.inputTokens + value.outputTokens;
    else tokensComplete = false;
  };
  for (const op of usage?.operations ?? []) {
    if (operations.has(op.id)) continue;
    operations.add(op.id);
    if (!op.calls?.length) callsComplete = false;
    // Operation totals and their constituent calls overlap.
    if (op.usage || !op.calls?.length) add(op.usage);
    for (const call of op.calls ?? []) {
      const key = JSON.stringify([op.id, call.id]);
      if (calls.has(key)) continue;
      calls.add(key);
      if (!op.usage) add(call.usage);
    }
  }
  return {
    tokens: tokensComplete ? knownTokens : null,
    calls: callsComplete ? calls.size : null,
    knownTokens,
    knownCalls: calls.size,
  };
}

const ratio = (n, d) => (d ? n / d : null);
function summary(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const quantile = (p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  const total = sorted.length ? sorted.reduce((a, b) => a + b, 0) : null;
  return {
    measured: sorted.length,
    total,
    mean: ratio(total, sorted.length),
    p50: quantile(0.5),
    p95: quantile(0.95),
  };
}
export function reduce(trials) {
  const groups = new Map();
  const resources = new Map();
  const counts = { pass: 0, fail: 0, unknown: 0, not_executed: 0 };
  for (const t of trials) {
    counts[t.verdict]++;
    const group = [t.scope, t.caseId, t.revision, t.datasetId, t.datasetRevision];
    const key = JSON.stringify(group);
    if (!resources.has(key)) resources.set(key, []);
    resources.get(key).push(t);
    for (const check of t.checks) {
      const { stage, predicate, expected, observed } = check;
      const id = JSON.stringify([...group, stage, predicate]);
      if (!groups.has(id))
        groups.set(id, {
          scope: t.scope,
          caseId: t.caseId,
          stage,
          predicate,
          planned: 0,
          not_executed: 0,
          unknown: 0,
          TP: 0,
          FP: 0,
          TN: 0,
          FN: 0,
          duplicates: 0,
        });
      const row = groups.get(id);
      row.planned++;
      row.duplicates += check.duplicates ?? 0;
      if (t.verdict === 'not_executed') row.not_executed++;
      else if (observed === null) row.unknown++;
      else row[observed ? (expected ? 'TP' : 'FP') : expected ? 'FN' : 'TN']++;
    }
  }
  const metrics = [...groups.values()].map((row) => {
    const { TP, FP, TN, FN, planned, unknown } = row;
    const executed = planned - row.not_executed;
    return {
      ...row,
      executed,
      coverage: ratio(executed - unknown, executed),
      plannedCoverage: ratio(executed - unknown, planned),
      precision: ratio(TP, TP + FP),
      recall: ratio(TP, TP + FN),
      f1: ratio(2 * TP, 2 * TP + FP + FN),
      fpr: ratio(FP, FP + TN),
    };
  });
  const tasks = [...resources.values()]
    .filter((rows) => rows[0].scope === 'e2e')
    .map((rows) => {
      const positive = rows.filter((t) => t.checks.some((c) => c.stage === 'task' && c.expected));
      const passed = positive.filter((t) => t.verdict === 'pass').length;
      return {
        caseId: rows[0].caseId,
        planned: positive.length,
        passed,
        confirmedRate: ratio(passed, positive.length),
      };
    });
  const costs = [...resources.values()].map((rows) => ({
    caseId: rows[0].caseId,
    scope: rows[0].scope,
    planned: rows.length,
    tokens: summary(rows.map((t) => t.cost.tokens)),
    calls: summary(rows.map((t) => t.cost.calls)),
    queueMs: summary(rows.map((t) => t.queueMs)),
    setupMs: summary(rows.map((t) => t.setupMs)),
    elapsedMs: summary(rows.map((t) => t.elapsedMs)),
    latencyMs: summary(rows.map((t) => t.latencyMs)),
  }));
  return { counts, tasks, metrics, costs, trials };
}
