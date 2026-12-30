import { verifyTrace } from '../trajectories/read.mjs';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bytes, confined, digest, read, write } from './files.mjs';

export async function freeze(out, plan, metadata) {
  await mkdir(out, { mode: 0o700 });
  await mkdir(join(out, 'evidence'), { mode: 0o700 });
  await write(join(out, 'execution.json'), plan.execution);
  await write(join(out, 'grading.json'), plan.grading);
  const manifest = {
    version: 1,
    metadata,
    execution: digest(bytes(plan.execution)),
    grading: digest(bytes(plan.grading)),
  };
  await write(join(out, 'manifest.json'), manifest);
  return digest(bytes(manifest));
}
export async function seal(out, results, manifest, traces) {
  const evidence = [];
  for (const [i, record] of results.entries()) {
    const error = traces?.[i]?.error;
    const details = traces?.[i]?.diagnostic;
    const result = error
      ? {
          ...record,
          traceError: error,
          ...(details && {
            diagnostics: [...(record.diagnostics ?? []), { phase: 'trace', ...details }],
          }),
        }
      : record;
    const hash = digest(bytes(result));
    await write(join(out, 'evidence', hash + '.json'), result);
    evidence.push(hash);
  }
  await write(join(out, 'seal.json'), { manifest, evidence, traces });
}
export async function restore(out, { includeTraces = false } = {}) {
  const seal = await read(await confined(out, 'seal.json'));
  async function checked(path, expected) {
    const data = await readFile(await confined(out, path));
    assert.equal(digest(data), expected, 'Archive changed: ' + path);
    return JSON.parse(data.toString());
  }
  const manifest = await checked('manifest.json', seal.manifest);
  assert.equal(manifest.version, 1);
  const execution = await checked('execution.json', manifest.execution);
  const grading = await checked('grading.json', manifest.grading);
  assert.equal(grading.length, execution.length);
  assert.equal(seal.evidence.length, execution.length);
  const schema = manifest.metadata.trace;
  if (schema) {
    assert.equal(schema.version, 1);
    assert.ok(
      Array.isArray(seal.traces) && seal.traces.length === execution.length,
      'Missing trace index',
    );
  } else assert.equal(seal.traces, undefined);
  const trials = [];
  for (const [i, hash] of seal.evidence.entries()) {
    assert.match(hash, /^[a-f0-9]{64}$/);
    const result = await checked('evidence/' + hash + '.json', hash);
    assert.equal(result.trialId, grading[i].trialId);
    assert.equal(result.trialId, execution[i].trialId);
    assert.equal(result.attemptId, execution[i].attemptId);
    const trace = schema && (await verifyTrace(out, schema.suiteRunId, seal.traces[i], result));
    trials.push({ result, definition: grading[i], hash, ...(includeTraces && { trace }) });
  }
  return { metadata: manifest.metadata, trials };
}
