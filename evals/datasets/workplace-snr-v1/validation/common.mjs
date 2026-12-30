import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmbeddingProvider } from '@hi-harness/memory';

export const here = dirname(fileURLToPath(import.meta.url));
export const dir = resolve(process.env.RUN_DIR);
export const tier = Number(process.argv[2]);
assert([30, 200, 1000].includes(tier));
export const model = 'gpt-6-luna';
export const stream = readFileSync(join(here, 'stream-' + tier + '.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((line, i) => {
    const { text, time } = JSON.parse(line);
    return { text, timestamp: time, turn_id: i + 1, channel: 'chat', role: 'user' };
  });
assert.equal(stream.length, tier);
export const questions = JSON.parse(readFileSync(join(here, 'questions.json'), 'utf8'));
assert.equal(questions.length, 18);
assert(['hh', 'linger', 'mem0'].some((name) => process.env.CELL === name + '-' + tier));
export const file = join(dir, process.env.CELL + '.json');
assert(!existsSync(file), 'refusing to overwrite an existing result');
// Count invocations at the adapter boundary independently of CLI receipts.
const requestCounts = {};
export function save(result) {
  result.requestCounts = requestCounts;
  assert.equal(result.recall.length, questions.length);
  writeFileSync(file + '.tmp', JSON.stringify(result) + '\n', { mode: 0o600 });
  renameSync(file + '.tmp', file);
}
export const embeddingConfig = {
  provider: 'local-onnx',
  model: 'towing/gte-small-zh',
  artifactPath: resolve(process.env.GTE),
  dtype: 'q8',
  dimensions: 512,
};
export async function encoder() {
  const manifest = JSON.parse(readFileSync(join(here, 'memory-model.json'), 'utf8'));
  const actual = JSON.parse(
    readFileSync(join(embeddingConfig.artifactPath, 'memory-model.json'), 'utf8'),
  );
  assert.deepEqual(actual, manifest, 'unexpected GTE model files');
  const provider = await createEmbeddingProvider(embeddingConfig);
  const test = '用于校验向量维度和归一化的本地样本。';
  const query = await provider.embedQuery(test);
  const [passage] = await provider.embedPassages([test]);
  assert.equal(query.length, 512);
  assert(query.every((v, i) => Math.abs(v - passage[i]) < 1e-5));
  return provider;
}
export function complete(stage, prompt, signal, schema) {
  requestCounts[stage] = (requestCounts[stage] ?? 0) + 1;
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.env.PYTHON || 'python3',
      [join(here, 'inference.py'), stage],
      { timeout: 520000, maxBuffer: 8 * 1024 * 1024, signal },
      (err, out, stderr) => {
        if (err)
          return reject(new Error(stage + ' ' + (stderr.trim().split('\n').at(-1) || err.name)));
        resolve(out);
      },
    );
    child.stdin.end(JSON.stringify({ prompt, schema }));
  });
}
