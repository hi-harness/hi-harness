import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { moduleRef } from './files.mjs';
import { restore } from './archive.mjs';
import { cost, reduce } from './metrics.mjs';

async function evaluate({ result, definition, hash }) {
  const { grader, graderHash, checks, ...identity } = definition;
  const { path } = await moduleRef('graders', grader.ref, graderHash);
  const { grade, revision } = await import(pathToFileURL(path).href);
  assert.equal(revision, grader.revision, 'Grader revision changed');
  const { observation, status, reason, attemptId, queueMs, setupMs, elapsedMs } = result;
  const facts = checks.map((check) => {
    const measured = status === 'observed' && observation?.complete;
    const fact = measured
      ? grade(observation, check, grader.params)
      : { observed: null, reason: reason ?? observation?.reason ?? 'incomplete' };
    assert.ok(
      fact && [true, false, null].includes(fact.observed),
      'Invalid check: ' + check.predicate,
    );
    assert.ok(fact.observed === null || fact.evidence?.length, 'Observed fact requires evidence');
    return { ...fact, ...check };
  });
  const verdict =
    status === 'not_executed'
      ? 'not_executed'
      : facts.some((f) => f.observed !== null && (f.expected !== f.observed || f.duplicates > 0))
        ? 'fail'
        : facts.some((f) => f.observed === null)
          ? 'unknown'
          : 'pass';
  return {
    ...identity,
    attemptId,
    verdict,
    reason: reason ?? observation?.reason,
    queueMs,
    setupMs,
    elapsedMs,
    latencyMs: observation?.latencyMs,
    cost: cost(result.usage),
    evidence: hash,
    checks: facts,
  };
}
export async function score(out) {
  const { metadata, trials } = await restore(out);
  for (const [name, hash] of Object.entries(metadata.scoring)) await moduleRef('core', name, hash);
  return { metadata, ...reduce(await Promise.all(trials.map(evaluate))) };
}
