import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Shared pins for development fixtures and the optional desktop model download.
export const bundledMemoryModelPath = 'models/gte-small-zh';
// GTE-small-zh q8: same size class and latency as BGE-small, better ranking on near-identical
// identifiers in the local recall evaluation. GTE uses no query or document prefix.
export const memoryModelManifest = {
  version: 1,
  model: 'towing/gte-small-zh',
  revision: '1c3bfeb9cff22ec8ae2cd6c3f689e52c1f25aeac',
  dimensions: 512,
  maxInputTokens: 512,
  queryPrefix: '',
  documentPrefix: '',
  pooling: 'cls',
  normalize: true,
  files: {
    'config.json': '26a36178a4981e7b7e3051f9bda895883c8189548c2a11af40bb4d858334b784',
    'tokenizer.json': '8e8184f15735871c9ce79b8b4a9b55c4daa10fe0f7aa8aa41c71ea90c045b523',
    'tokenizer_config.json': '958973d827db4a98b9b1c953e5f006bcf63c58e83af9440c31b04a6fc82dba32',
    'special_tokens_map.json': '5d5b662e421ea9fac075174bb0688ee0d9431699900b90662acd44b2a350503a',
    'vocab.txt': 'fc4b55153cc8633a75d9142e721f05e26c833b186b356b1b9251f3f789ed75e4',
    'onnx/model_quantized.onnx': '697f3b20b8a4f8e245e8aca75b0bfe33a56d60bd0c1de9ad5c94a1e08d2d48dc',
  },
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function regularFile(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error('Model asset must be a regular file');
  return readFile(file);
}

/** The trusted manifest is a build input; the cached manifest cannot choose files or digests. */
export async function verifyMemoryModel(directory, manifest = memoryModelManifest) {
  const stored = JSON.parse(await regularFile(join(directory, 'memory-model.json')));
  if (JSON.stringify(stored) !== JSON.stringify(manifest))
    throw new Error('Model manifest does not match the pinned build input');
  for (const [name, expected] of Object.entries(manifest.files)) {
    if (hash(await regularFile(join(directory, name))) !== expected)
      throw new Error(`Model checksum mismatch: ${name}`);
  }
}

async function writeAtomic(file, bytes) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = file + '.' + randomUUID() + '.download';
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Used by both the explicit developer command and DMG packaging, never by product requests. */
export async function prepareMemoryModel(
  directory,
  { manifest = memoryModelManifest, fetchFile = globalThis.fetch } = {},
) {
  for (const [name, expected] of Object.entries(manifest.files)) {
    const file = join(directory, name);
    let existing;
    try {
      existing = await regularFile(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (existing && hash(existing) === expected) continue;
    const response = await fetchFile(
      `https://huggingface.co/${manifest.model}/resolve/${manifest.revision}/${name}`,
      { signal: AbortSignal.timeout(120_000) },
    );
    if (!response.ok) throw new Error(`Model download failed (${response.status}): ${name}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (hash(bytes) !== expected) throw new Error(`Model checksum mismatch: ${name}`);
    await writeAtomic(file, bytes);
  }
  await writeAtomic(join(directory, 'memory-model.json'), JSON.stringify(manifest, null, 2) + '\n');
  await verifyMemoryModel(directory, manifest);
  return directory;
}

/** Copies only pinned assets, so credentials or runtime files in a cache never enter hi harness.app. */
export async function bundleMemoryModel(cacheDirectory, resources, options = {}) {
  const manifest = options.manifest ?? memoryModelManifest;
  await prepareMemoryModel(cacheDirectory, options);
  const destination = join(resources, bundledMemoryModelPath);
  await rm(destination, { recursive: true, force: true });
  for (const name of [...Object.keys(manifest.files), 'memory-model.json']) {
    const target = join(destination, name);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(cacheDirectory, name), target);
  }
  await copyFile(
    new URL('./assets/gte-model-notice.txt', import.meta.url),
    join(destination, 'MODEL-NOTICE.txt'),
  );
  // Recheck the actual bundle, including a possible source change during copying.
  await verifyMemoryModel(destination, manifest);
  return destination;
}
