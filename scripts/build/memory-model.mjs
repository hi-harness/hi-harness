import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Shared pins for development fixtures and the optional desktop model download.
export const bundledMemoryModelPath = 'models/multilingual-e5-small';
// Multilingual-e5-small q8: 384d bilingual (zh/en) model with balanced cross-lingual recall.
// E5 models require "query: " and "passage: " prefixes with mean pooling.
export const memoryModelManifest = {
  version: 1,
  model: 'Xenova/multilingual-e5-small',
  revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78',
  dimensions: 384,
  maxInputTokens: 512,
  queryPrefix: 'query: ',
  documentPrefix: 'passage: ',
  pooling: 'mean',
  normalize: true,
  files: {
    'config.json': 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1',
    'tokenizer.json': '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39',
    'tokenizer_config.json': 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b',
    'special_tokens_map.json': 'd05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7',
    'sentencepiece.bpe.model': 'cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865',
    'onnx/model_quantized.onnx': 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',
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
    const primaryBase = process.env.HF_ENDPOINT?.replace(/\/+$/, '') || 'https://hf-mirror.com';
    const urls = [
      `${primaryBase}/${manifest.model}/resolve/${manifest.revision}/${name}`,
      `https://huggingface.co/${manifest.model}/resolve/${manifest.revision}/${name}`,
    ];
    let bytes;
    let lastError;
    for (const url of [...new Set(urls)]) {
      try {
        const response = await fetchFile(url, { signal: AbortSignal.timeout(120_000) });
        if (!response.ok) throw new Error(`Model download failed (${response.status}): ${name}`);
        bytes = Buffer.from(await response.arrayBuffer());
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!bytes) throw lastError ?? new Error(`Model download failed: ${name}`);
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
