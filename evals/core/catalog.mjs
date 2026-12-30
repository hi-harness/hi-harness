import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { root, read, confined, moduleRef, digest, bytes } from './files.mjs';

const valid = (id) => typeof id === 'string' && /^[\w-]+(?:\.[\w-]+)*$/.test(id);
const revision = (n) => Number.isSafeInteger(n) && n > 0;
async function rows(folder, ref) {
  const text = await readFile(await confined(folder, ref), 'utf8');
  const result = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    assert.ok(valid(row.id) && !result.has(row.id), 'Invalid or duplicate sample in ' + ref);
    result.set(row.id, row);
  }
  assert.ok(result.size, 'Empty dataset');
  return result;
}
async function descriptor(folder, base) {
  const spec = await read(await confined(folder, 'case.json'));
  const { id, suites, tags = [], scope, dataset, grader, window } = spec;
  assert.ok(
    valid(id) && revision(spec.revision) && valid(dataset.id) && revision(dataset.revision),
    'Invalid identity',
  );
  assert.ok(
    Array.isArray(suites) &&
      suites.length &&
      Array.isArray(tags) &&
      [...suites, ...tags].every(valid),
    'Invalid selection metadata',
  );
  assert.ok(
    ['stage', 'e2e'].includes(scope) && revision(grader.revision),
    'Invalid scope or grader revision',
  );
  assert.ok(
    revision(window.deadlineMs) &&
      revision(window.observeUntilMs) &&
      window.deadlineMs <= window.observeUntilMs,
    'Invalid observation window',
  );
  const environment = await read(await confined(folder, spec.environment));
  if (dataset.shared) assert.ok(valid(dataset.shared), 'Bad shared dataset ID');
  const data = dataset.shared ? await confined(join(base, 'datasets'), dataset.shared) : folder;
  const inputs = await rows(data, dataset.inputs);
  const labels = await rows(dataset.sharedLabels ? data : folder, dataset.labels);
  assert.deepEqual(
    [...inputs.keys()].sort(),
    [...labels.keys()].sort(),
    'Input and label IDs differ',
  );
  const samples = [...inputs.keys()].sort().map((sampleId) => {
    assert.deepEqual(
      Object.keys(inputs.get(sampleId)).sort(),
      ['id', 'input'],
      'Only id and input belong in execution data',
    );
    const { input } = inputs.get(sampleId);
    const { checks } = labels.get(sampleId);
    assert.ok(input && typeof input === 'object' && !Array.isArray(input), 'Missing input');
    assert.ok(Array.isArray(checks) && checks.length, 'Missing labels');
    assert.ok(
      checks.every((check) =>
        Object.keys(check).every((key) =>
          ['stage', 'unitId', 'predicate', 'expected'].includes(key),
        ),
      ),
      'Unknown check field',
    );
    if (scope === 'e2e')
      assert.ok(
        checks.some((c) => c.stage === 'task'),
        'E2E sample requires a task check: ' + sampleId,
      );
    const keys = new Set();
    for (const { stage, unitId, predicate, expected } of checks) {
      const key = JSON.stringify([stage, unitId, predicate]);
      assert.ok(
        [stage, unitId, predicate].every(valid) && typeof expected === 'boolean' && !keys.has(key),
        'Invalid or duplicate opportunity',
      );
      keys.add(key);
    }
    return { sampleId, input, checks };
  });
  const modules = {};
  for (const [group, name] of Object.entries({
    environments: environment.builder,
    adapters: spec.adapter,
    graders: grader.ref,
  })) {
    modules[group] = (await moduleRef(group, name)).hash;
  }
  const hash = digest(bytes({ spec, environment, samples, modules }));
  const stages = [...new Set(samples.flatMap((s) => s.checks.map((c) => c.stage)))].sort();
  return { spec, environment, samples, modules, hash, stages };
}

export async function discover(base = root) {
  const entries = [];
  async function walk(folder) {
    const children = await readdir(folder, { withFileTypes: true });
    if (children.some((f) => f.name === 'case.json')) {
      try {
        entries.push(await descriptor(folder, base));
      } catch (error) {
        throw Error(folder + ' ' + error.message, { cause: error });
      }
    }
    for (const child of children) {
      if (
        child.isDirectory() &&
        !child.name.startsWith('.') &&
        !['node_modules', 'dist', 'out'].includes(child.name)
      )
        await walk(join(folder, child.name));
    }
  }
  await walk(join(base, 'cases'));
  assert.equal(new Set(entries.map((c) => c.spec.id)).size, entries.length, 'Duplicate case ID');
  return entries.sort((a, b) => (a.spec.id < b.spec.id ? -1 : 1));
}

export function select(all, filters) {
  let chosen = all;
  for (const [key, get] of Object.entries({
    case: (c) => [c.spec.id],
    suite: (c) => c.spec.suites,
    scope: (c) => [c.spec.scope],
    tag: (c) => c.spec.tags ?? [],
    stage: (c) => c.stages,
  })) {
    const requested = filters[key] ?? [];
    for (const name of requested)
      assert.ok(
        all.some((c) => get(c).includes(name)),
        'Unknown ' + key + ' ' + name,
      );
    if (requested.length)
      chosen = chosen.filter((c) => requested.some((name) => get(c).includes(name)));
  }
  assert.ok(chosen.length, 'Empty selection');
  return chosen;
}

export function plan(selected, repeat = 1) {
  assert.ok(Number.isSafeInteger(repeat) && repeat >= 1 && repeat <= 100);
  const execution = [],
    grading = [];
  for (const { spec, environment, samples, modules, hash } of selected) {
    const { id, revision, scope, dataset, adapter, grader, window } = spec;
    for (const { sampleId, input, checks } of samples)
      for (let round = 1; round <= repeat; round++) {
        const trialId = randomUUID();
        execution.push({
          trialId,
          attemptId: randomUUID(),
          adapter,
          environment,
          input,
          window,
          adapterHash: modules.adapters,
          environmentHash: modules.environments,
        });
        grading.push({
          trialId,
          caseId: id,
          revision,
          scope,
          sampleId,
          round,
          datasetId: dataset.id,
          datasetRevision: dataset.revision,
          definitionHash: hash,
          grader,
          graderHash: modules.graders,
          checks,
        });
      }
  }
  return { execution, grading };
}
