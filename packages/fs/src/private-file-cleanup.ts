import { lstat, mkdir, open, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { identifyPrivateFile, readPrivateBytesFile } from './private-files.js';

export interface PrivateFileCleanupEntry {
  readonly name: string;
  readonly fileKey: string;
}

const localName = /^[a-zA-Z0-9_.-]{1,160}$/;

function assertLocalName(value: string): void {
  if (!localName.test(value) || value === '.' || value === '..')
    throw new Error('Invalid private cleanup path segment');
}

async function optional<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function checkDirectory(path: string): Promise<boolean> {
  const stat = await optional(lstat(path));
  if (!stat) return false;
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== 'win32' &&
      (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) ||
    (await realpath(path)) !== path
  )
    throw new Error('Expected a canonical private cleanup directory');
  return true;
}

async function checkedDirectory(
  root: string,
  segments: readonly string[],
  create = false,
): Promise<string | undefined> {
  if (!isAbsolute(root) || !(await checkDirectory(root)))
    throw new Error('Invalid private cleanup root');
  let directory = root;
  for (const segment of segments) {
    assertLocalName(segment);
    const child = join(directory, segment);
    if (!(await checkDirectory(child))) {
      if (!create) return undefined;
      await mkdir(child, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      await syncPrivateDirectory(directory);
      if (!(await checkDirectory(child))) throw new Error('Private directory disappeared');
    }
    directory = child;
  }
  return directory;
}

export async function preparePrivateFileDirectory(root: string, segments: readonly string[]) {
  return (await checkedDirectory(root, segments, true))!;
}

export async function syncPrivateDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fileKey(directory: string, name: string): Promise<string | undefined> {
  assertLocalName(name);
  const path = join(directory, name);
  const identity = await optional(identifyPrivateFile(path));
  if (!identity) return undefined;
  if (identity.location !== path || !identity.fileKey)
    throw new Error('Expected a stable private cleanup file identity');
  return identity.fileKey;
}

export async function inspectPrivateCleanupFiles(
  root: string,
  segments: readonly string[],
  names: readonly string[],
): Promise<PrivateFileCleanupEntry[]> {
  const directory = await checkedDirectory(root, segments);
  if (!directory) return [];
  const entries: PrivateFileCleanupEntry[] = [];
  for (const name of names) {
    const identity = await fileKey(directory, name);
    if (identity) entries.push({ name, fileKey: identity });
  }
  return entries;
}

/** Caller owns the resource lock and has persisted the exact file identities before deletion. */
export async function removeIdentifiedPrivateFiles(
  root: string,
  segments: readonly string[],
  names: readonly string[],
  operationId: string,
  entries: readonly PrivateFileCleanupEntry[],
  expectedContents: Readonly<Record<string, string>> = {},
): Promise<void> {
  assertLocalName(operationId);
  const expected = new Map(entries.map(({ name, fileKey }) => [name, fileKey]));
  if (expected.size !== entries.length || entries.some(({ name }) => !names.includes(name)))
    throw new Error('Invalid private cleanup inventory');
  const directory = await checkedDirectory(root, segments);
  if (!directory) return;
  const stagedDirectory = join(directory, '.cleanup-' + operationId);
  const hasStaging = await checkDirectory(stagedDirectory);
  const found: { name: string; staged: boolean; fileKey: string }[] = [];
  for (const name of names) {
    const original = await fileKey(directory, name);
    const staged = hasStaging ? await fileKey(stagedDirectory, name) : undefined;
    const identity = original ?? staged;
    if ((original && staged) || (identity && identity !== expected.get(name)))
      throw new Error('Private cleanup file identity changed');
    if (identity) {
      await assertExpectedContents(
        join(staged ? stagedDirectory : directory, name),
        expectedContents[name],
      );
      found.push({ name, fileKey: identity, staged: !!staged });
    }
  }
  if (!hasStaging && found.length) await mkdir(stagedDirectory, { mode: 0o700 });
  for (const { name, staged, fileKey: expectedKey } of found) {
    if (!(await checkDirectory(directory)) || !(await checkDirectory(stagedDirectory)))
      throw new Error('Private cleanup directory changed');
    const original = await fileKey(directory, name);
    const stagedKey = await fileKey(stagedDirectory, name);
    if (staged ? original || stagedKey !== expectedKey : stagedKey || original !== expectedKey)
      throw new Error('Private cleanup file identity changed');
    const moved = join(stagedDirectory, name);
    if (!staged) await rename(join(directory, name), moved);
    if ((await fileKey(stagedDirectory, name)) !== expectedKey)
      throw new Error('Private cleanup file identity changed after moving it');
    await assertExpectedContents(moved, expectedContents[name]);
    await unlink(moved);
  }
  if (hasStaging || found.length) await rmdir(stagedDirectory);
  await syncPrivateDirectory(directory);
}

async function assertExpectedContents(path: string, expected: string | undefined) {
  if (expected === undefined) return;
  const content = await readPrivateBytesFile(path, 8192);
  if (!content || !Buffer.from(content.bytes).equals(Buffer.from(expected)))
    throw new Error('Private cleanup file contents changed');
}
