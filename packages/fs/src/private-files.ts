import { realpath, chmod, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { readLocalFileChunks } from './private-stream.js';
import { constants, type BigIntStats } from 'node:fs';
import { fileRevision, localFileRevision, readLocalConfigText } from './local.js';
import { renameAfterUnlock } from './rename.js';

type MeasureWrite = <T>(stage: string, work: () => Promise<T>) => Promise<T>;
const directWrite: MeasureWrite = (_stage, work) => work();

/** Application-owned files only; callers choose a dedicated data directory. */
export async function preparePrivateFile(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, 'a', 0o600);
  await file.close();
  await chmod(path, 0o600);
}

export async function writePrivateTextFile(path: string, text: string): Promise<void> {
  await replacePrivateFile(path, text, false);
}

/** Atomically publish a private copy of a trusted regular file with bounded memory. */
export async function copyPrivateFile(source: string, destination: string) {
  await replacePrivateFile(destination, readLocalFileChunks(source), false);
}
async function replacePrivateFile(
  path: string,
  content: string | Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  trackRevision: boolean,
  measure: MeasureWrite = directWrite,
  beforeRename?: () => void,
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await measure('full.write', () => file.writeFile(content));
      await measure('full.fsync', () => file.sync());
      await renameAfterUnlock(temporary, path, beforeRename);
      // Windows 的普通目录句柄无法执行 fsync；文件内容已在同目录替换前同步。
      if (process.platform !== 'win32') {
        const directory = await open(dirname(path), 'r');
        try {
          await measure('full.directory_fsync', () => directory.sync());
        } finally {
          await directory.close();
        }
      }
      return trackRevision ? fileRevision(await file.stat({ bigint: true })) : undefined;
    } finally {
      await file.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Extend a verified regular file with one append, or publish a replacement snapshot. */
export async function publishPrivateTextSnapshot(
  path: string,
  full: () => string | Iterable<Uint8Array>,
  append?: { revision: string; suffix: () => string | Iterable<Uint8Array> },
  measure: MeasureWrite = directWrite,
): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const target = join(await realpath(dirname(path)), basename(path));
  const release = await measure('lock', () =>
    lockfile.lock(target, {
      realpath: false,
      retries: { retries: 30, minTimeout: 20, maxTimeout: 100 },
    }),
  );
  try {
    if (append && (await localFileRevision(target)) === append.revision) {
      const file = await open(
        target,
        constants.O_WRONLY |
          (process.platform === 'win32' ? 0 : constants.O_APPEND) |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK,
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ELOOP') return undefined;
        throw error;
      });
      if (file) {
        try {
          const before = await file.stat({ bigint: true });
          if (before.isFile() && fileRevision(before) === append.revision) {
            try {
              await measure('append.write', async () => {
                const suffix = append.suffix();
                // Windows append-only handles cannot truncate on rollback. The lock protects this offset.
                let position = Number(before.size);
                for (const bytes of typeof suffix === 'string' ? [Buffer.from(suffix)] : suffix) {
                  const { bytesWritten } = await file.write(bytes, 0, bytes.length, position);
                  if (bytesWritten !== bytes.length)
                    throw new Error('Incomplete transcript append');
                  position += bytesWritten;
                }
              });
              await measure('append.fsync', () => file.sync());
            } catch (error) {
              await file.truncate(Number(before.size));
              await measure('rollback.fsync', () => file.sync());
              throw error;
            }
            const revision = fileRevision(await file.stat({ bigint: true }));
            if ((await localFileRevision(target)) === revision) return revision;
          }
        } finally {
          await file.close();
        }
      }
    }
    return (await replacePrivateFile(target, full(), true, measure))!;
  } finally {
    await release();
  }
}

/** Serialize a private read/modify/write across processes, then atomically replace the file. */
export async function updatePrivateTextFile(
  path: string,
  update: (current: string | undefined) => string | Promise<string>,
  maxBytes?: number,
): Promise<void> {
  await withPrivateFileLock(path, async () => {
    const current = await readLocalConfigText(path, {
      optional: true,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });
    const next = await update(current);
    if (next !== current) await writePrivateTextFile(path, next);
  });
}

/** Read a bounded regular file published atomically by updatePrivateBytesFile. */
export async function readPrivateBytesFile(
  path: string,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; revision: string } | undefined> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid private binary file size');
    const bytes = Buffer.allocUnsafe(Number(stat.size) + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const end = await file.stat({ bigint: true });
    if (size !== Number(stat.size) || end.size !== stat.size || end.mtimeNs !== stat.mtimeNs)
      throw new Error('Private binary file changed during read');
    return { bytes: bytes.subarray(0, size), revision: fileRevision(stat) };
  } finally {
    await file.close();
  }
}

/** Serialize a binary update. Returning undefined skips the write. */
export async function updatePrivateBytesFile(
  path: string,
  maxBytes: number,
  update: (
    current: Awaited<ReturnType<typeof readPrivateBytesFile>>,
  ) => Promise<Uint8Array | undefined>,
  beforeRename?: () => void,
): Promise<string | undefined> {
  return withPrivateFileLock(
    path,
    async () => {
      const next = await update(await readPrivateBytesFile(path, maxBytes));
      if (next === undefined) return undefined;
      if (next.byteLength > maxBytes) throw new Error('Invalid private binary file size');
      return replacePrivateFile(path, next, true, directWrite, beforeRename);
    },
    // A supervised worker can exit while locking binary control state. Allow the same
    // stale-lock check as a normal update to clear that lock before recovery reads it.
    130,
  );
}

async function withPrivateFileLock<T>(
  path: string,
  work: () => Promise<T>,
  attempts = 30,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  const release = await lockfile.lock(path, {
    realpath: false,
    stale: 10_000,
    retries: { retries: attempts, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (existing && (!existing.isFile() || existing.isSymbolicLink()))
      throw new Error('Private update requires a regular file');
    return await work();
  } finally {
    await release();
  }
}

/** Stage a private directory and publish it by rename, restoring the previous copy on failure. */
export async function replacePrivateDirectory(
  destination: string,
  files: ReadonlyMap<string, Uint8Array>,
  beforeReplace?: () => Promise<void>,
): Promise<void> {
  if (!isAbsolute(destination)) throw new Error('Destination must be absolute');
  const staging = join(
    dirname(destination),
    '.staging-' + basename(destination) + '-' + randomUUID(),
  );
  const retired = join(dirname(destination), '.old-' + basename(destination) + '-' + randomUUID());
  try {
    for (const [name, bytes] of files) {
      const target = resolve(staging, name);
      const entry = relative(staging, target);
      if (!entry || entry === '..' || entry.startsWith('..' + sep) || isAbsolute(entry))
        throw new Error('Invalid directory entry');
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { mode: 0o600 });
    }
    await beforeReplace?.();
    let replaced = false;
    try {
      await rename(destination, retired);
      replaced = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await rename(staging, destination);
    } catch (error) {
      if (replaced) await rename(retired, destination);
      throw error;
    }
    if (replaced) await rm(retired, { recursive: true, force: true });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Caller holds its resource locks. Preserve retired ownership evidence without overwriting it. */
export async function archivePrivateFiles(
  destination: string,
  files: ReadonlyArray<readonly [string, string]>,
): Promise<void> {
  if (!isAbsolute(destination)) throw new Error('Archive path must be absolute');
  for (const [source, name] of files) {
    if (!isAbsolute(source) || !/^[a-zA-Z0-9_.-]+$/.test(name) || name === '.' || name === '..')
      throw new Error('Invalid archive entry');
    await assertExistingPrivateFile(source);
  }
  await mkdir(destination, { mode: 0o700 });
  for (const [source, name] of files) await rename(source, join(destination, name));
}

async function privateFileStat(path: string, links = 1n) {
  if (!isAbsolute(path)) throw new Error('Private file path must be absolute');
  const value = await lstat(path, { bigint: true });
  const owner = process.getuid?.();
  if (
    !value.isFile() ||
    value.isSymbolicLink() ||
    value.nlink !== links ||
    (process.platform !== 'win32' &&
      (owner === undefined || value.uid !== BigInt(owner) || (value.mode & 0o077n) !== 0n))
  )
    throw new Error('Expected an existing private regular file');
  return value;
}

function privateFileKey(value: BigIntStats): string | undefined {
  // Linux can expose mutable ctime as birthtime where the filesystem lacks creation times.
  const birth =
    (process.platform === 'darwin' || process.platform === 'win32') && value.birthtimeNs > 0n
      ? `:${value.birthtimeNs}`
      : '';
  return value.ino === 0n ? undefined : `${value.dev}:${value.ino}${birth}`;
}

/** Recovery only: verify the two names of a file interrupted during no-replace publication. */
export async function identifyPrivatePublicationPair(path: string, reservation: string) {
  const value = await privateFileStat(path, 2n);
  const reserved = await privateFileStat(reservation, 2n);
  const fileKey = privateFileKey(value);
  if (
    path === reservation ||
    (await realpath(path)) !== path ||
    (await realpath(reservation)) !== reservation ||
    !fileKey ||
    privateFileKey(reserved) !== fileKey
  )
    throw new Error('Private publication does not match its reservation');
  return { location: path, fileKey };
}

/** Existing ownership ledgers must never be implicitly created during recovery. */
export async function assertExistingPrivateFile(path: string): Promise<void> {
  await privateFileStat(path);
}

/** Inspect an existing private file using one snapshot of its filesystem metadata. */
export async function inspectPrivateFile(
  path: string,
  opened?: FileHandle,
): Promise<{
  location: string;
  fileKey?: string;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}> {
  const value = await privateFileStat(path);
  if (opened) {
    const expected = await opened.stat({ bigint: true });
    if (value.dev !== expected.dev || value.ino !== expected.ino)
      throw new Error('Private file identity changed after opening');
  }
  const location = await realpath(path);
  const fileKey = privateFileKey(value);
  return {
    location,
    ...(fileKey === undefined ? {} : { fileKey }),
    size: value.size,
    mtimeNs: value.mtimeNs,
    ctimeNs: value.ctimeNs,
  };
}

/** Compare private files even when their configured paths differ. */
export async function identifyPrivateFile(
  path: string,
  opened?: FileHandle,
): Promise<{ location: string; fileKey?: string }> {
  const { location, fileKey } = await inspectPrivateFile(path, opened);
  return { location, ...(fileKey === undefined ? {} : { fileKey }) };
}

/** Truncate an owned file without replacing its inode. */
export async function truncateIdentifiedPrivateFile(
  path: string,
  expected: { readonly location: string; readonly fileKey?: string },
): Promise<void> {
  const file = await open(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  try {
    const identity = await identifyPrivateFile(path, file);
    if (
      !identity.fileKey ||
      identity.location !== expected.location ||
      identity.fileKey !== expected.fileKey
    )
      throw new Error('Private file identity changed before truncation');
    await file.truncate(0);
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Delete a private file; a missing file is already in the intended state. */
export async function removePrivateFile(path: string): Promise<void> {
  await rm(path, { force: true });
}
