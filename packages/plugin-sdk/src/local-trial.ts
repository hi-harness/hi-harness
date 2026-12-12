import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  ApplicationError,
  type PluginTrialInput,
  type PluginTrialReview,
} from '@hi-harness/contracts';
import {
  createPrivateDirectory,
  createPrivateFile,
  createPrivateTempDirectory,
  readNpmArchive,
  removeDirectory,
} from '@hi-harness/fs';
import { prepareExtension } from './loader.js';
import { validatePluginFiles } from './validate.js';

const maxBytes = 8 * 1024 * 1024;
const maxFiles = 512;
const encoded = z.string().max(4 * Math.ceil(maxBytes / 3));
const trialInput = z.union([
  z.strictObject({ archive: encoded.min(1) }),
  z.strictObject({
    files: z
      .array(z.strictObject({ path: z.string().min(1).max(256), data: encoded }))
      .min(1)
      .max(maxFiles),
  }),
]);

function invalid() {
  return new ApplicationError('invalid_request', 'Invalid local plugin package');
}

function safePath(path: string) {
  return (
    path.length <= 256 &&
    path
      .split('/')
      .every(
        (part) =>
          /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(part) &&
          !part.endsWith('.') &&
          !/^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  );
}

export function parsePluginTrialInput(value: unknown): PluginTrialInput {
  const result = trialInput.safeParse(value);
  if (!result.success) throw invalid();
  const input = result.data;
  const seen = new Set<string>();
  let total = 0;
  for (const { path, data } of 'files' in input
    ? input.files
    : [{ path: 'trial.tgz', data: input.archive }]) {
    const normalized = path.toLowerCase();
    if (!safePath(path) || seen.has(normalized)) throw invalid();
    seen.add(normalized);
    total += Buffer.byteLength(data, 'base64');
    if (
      total > maxBytes ||
      data.length % 4 ||
      Buffer.from(data, 'base64').toString('base64') !== data
    )
      throw invalid();
  }
  return input;
}

async function write(path: string, bytes: Uint8Array) {
  await createPrivateDirectory(dirname(path));
  const file = await createPrivateFile(path);
  try {
    await file.writeFile(bytes);
  } finally {
    await file.close();
  }
}

async function inspect(input: PluginTrialInput, root: string) {
  try {
    let source: ReadonlyMap<string, Uint8Array>;
    if ('archive' in input) {
      const archive = join(root, 'trial.tgz');
      await write(archive, Buffer.from(input.archive, 'base64'));
      source = await readNpmArchive(archive);
      if (
        source.size > maxFiles ||
        [...source.values()].reduce((sum, b) => sum + b.length, 0) > maxBytes
      )
        throw invalid();
    } else {
      source = new Map(input.files.map((file) => [file.path, Buffer.from(file.data, 'base64')]));
    }
    // Materialize only the validated module graph and declared UI, never arbitrary archive entries.
    const checked = new Map<string, Uint8Array>();
    const result = await validatePluginFiles(
      async (path) => {
        if (!safePath(path)) throw invalid();
        const contents = source.get(path);
        if (contents) checked.set(path, contents);
        return contents;
      },
      { directory: 'files' in input, trial: true },
    );
    const review: PluginTrialReview = {
      name: result.name,
      version: result.version,
      kind: result.kind,
      permissions: result.permissions,
      ...(result.runtimeApi && { runtimeApi: result.runtimeApi }),
      ...(result.pluginId && { pluginId: result.pluginId }),
    };
    return { checked, review };
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw invalid();
  }
}

export async function inspectPluginTrial(input: PluginTrialInput): Promise<PluginTrialReview> {
  const root = await createPrivateTempDirectory('hh-trial-inspect-');
  try {
    return (await inspect(input, root)).review;
  } finally {
    await removeDirectory(root);
  }
}

export async function preparePluginTrial(
  input: PluginTrialInput,
  beforeImport?: (review: PluginTrialReview) => void,
) {
  const root = await createPrivateTempDirectory('hh-plugin-trial-');
  const cleanup = () => removeDirectory(root);
  try {
    const { checked, review } = await inspect(input, root);
    beforeImport?.(review);
    const { name, version } = review;
    const directory = randomUUID();
    const folder = join(root, directory, 'node_modules', name);
    for (const [path, bytes] of checked) await write(join(folder, path), bytes);
    const { registration, metadata } = await prepareExtension(
      root,
      directory,
      name,
      version,
      review.permissions,
    );
    const sourceFingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    registration.developmentTrial = { sourceFingerprint, removable: true };
    return { registration, cleanup, name, version, metadata };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
