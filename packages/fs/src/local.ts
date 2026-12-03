import {
  access,
  cp,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  lstat,
  readFile,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import lockfile from 'proper-lockfile';
import type { LocalConfigReadOptions } from './api.js';
import { installPrivateDirectory } from './private-install.js';

/** Trusted startup configuration, never a client-supplied path. No config content in errors. */
export async function readLocalConfigText(
  filename: string,
  options: LocalConfigReadOptions = {},
): Promise<string | undefined> {
  const limit = options.maxBytes ?? 1_048_576;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16_777_216)
    throw new Error('Invalid configuration size limit');
  const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (options.optional && error.code === 'ENOENT') return undefined;
      throw new Error('Cannot open local configuration file');
    },
  );
  if (!file) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit)
      throw new Error('Configuration must be a regular file within size limit');
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const result = await file.read(bytes, length, bytes.length - length, length);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    if (length > limit) throw new Error('Configuration exceeds size limit');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    await file.close();
  }
}

/** Bundled, trusted package assets only; never pass a request-supplied URL. */
export async function readPackageText(url: { protocol: string; href: string }): Promise<string> {
  if (url.protocol !== 'file:') throw new Error('Package assets must use file URLs');
  return readFile(new URL(url.href), 'utf8');
}

/** Trusted service configuration only. Not an API for client-supplied file paths. */
export async function prepareLocalDatabaseFile(
  filename: string,
  options: { mustExist?: boolean; allowEmpty?: boolean } = {},
): Promise<string> {
  const absolute = path.resolve(filename);
  if (!options.mustExist) await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
  const directory = await realpath(path.dirname(absolute)).catch((error: NodeJS.ErrnoException) => {
    if (options.mustExist && error.code === 'ENOENT')
      throw new Error('database_file_missing', { cause: error });
    throw error;
  });
  const resolved = path.join(directory, path.basename(absolute));
  const existing = await lstat(resolved).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error('Database must be a regular file, not a symbolic link');
  }
  if (existing && existing.nlink !== 1)
    throw new Error('Database must not have multiple hard links');
  if (options.mustExist) {
    if (!existing || (!existing.size && !options.allowEmpty))
      throw new Error('database_file_missing');
    return resolved;
  }
  const file = await open(resolved, 'a', 0o600);
  await file.close();
  return resolved;
}

function requireAbsolute(value: string): void {
  if (!path.isAbsolute(value)) throw new Error('Local file paths must be absolute');
}

export async function readOptionalTextFile(filename: string): Promise<string | null> {
  requireAbsolute(filename);
  try {
    return await readFile(filename, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readOptionalTextFilePrefix(
  filename: string,
  maxBytes: number,
): Promise<string | null> {
  requireAbsolute(filename);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 65_536)
    throw new Error('Invalid local file prefix size');
  const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    },
  );
  if (!file) return null;
  try {
    if (!(await file.stat()).isFile()) return null;
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) return buffer.toString('utf8', 0, size);
      size += bytesRead;
    }
    const prefix = buffer.subarray(0, maxBytes);
    return prefix.toString('utf8', 0, prefix.lastIndexOf(10) + 1);
  } finally {
    await file.close();
  }
}

export function fileRevision(
  file: Record<'dev' | 'ino' | 'mtimeNs' | 'ctimeNs' | 'size', bigint>,
): string {
  return `${file.dev}:${file.ino}:${file.mtimeNs}:${file.ctimeNs}:${file.size}`;
}

export async function localFileRevision(filename: string): Promise<string | null> {
  requireAbsolute(filename);
  try {
    const file = await stat(filename, { bigint: true });
    return fileRevision(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Last modification time of a regular file, or null when it does not exist. */
export async function fileModifiedAt(filename: string): Promise<Date | null> {
  requireAbsolute(filename);
  try {
    return (await stat(filename)).mtime;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function localFileSize(filename: string): Promise<number | null> {
  requireAbsolute(filename);
  try {
    return (await stat(filename)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Whether a trusted absolute path resolves to a regular executable file. */
export async function isLocalExecutableFile(filename: string): Promise<boolean> {
  requireAbsolute(filename);
  try {
    if (!(await stat(filename)).isFile()) return false;
    await access(filename, constants.X_OK);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM')
      return false;
    throw error;
  }
}

/** Canonical path of a trusted CLI executable, including targets of installation symlinks. */
export async function resolveLocalExecutableFile(filename: string): Promise<string | null> {
  if (!(await isLocalExecutableFile(filename))) return null;
  try {
    return await realpath(filename);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return null;
    throw error;
  }
}

/** Check a trusted absolute path for a regular file without requiring execute access. */
export async function isLocalRegularFile(filename: string): Promise<boolean> {
  requireAbsolute(filename);
  try {
    return (await stat(filename)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export async function prepareFilePath(filename: string): Promise<void> {
  requireAbsolute(filename);
  const directory = path.dirname(filename);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    if (!(await stat(filename)).isFile()) {
      throw new Error('Target path must identify a regular file');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Prepare an upper PA Runtime Service workspace from trusted Agent configuration. */
export async function prepareAgentWorkspace(directory: string): Promise<void> {
  requireAbsolute(directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await stat(directory)).isDirectory())
    throw new Error('Agent workspace must be a directory');
}

/** A missing or empty workspace has no files to protect during an ownership change. */
export async function localDirectoryHasEntries(directory: string): Promise<boolean> {
  requireAbsolute(directory);
  try {
    return (await readdir(directory)).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Names of the direct subdirectories; a missing directory has none. Symbolic links are skipped. */
export async function listDirectories(directory: string): Promise<string[]> {
  requireAbsolute(directory);
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** 可用作单个可见子目录的名称，保留原始拼写。 */
export function isVisibleDirectoryName(name: string): boolean {
  return name.trim().length > 0 && !name.startsWith('.') && !/[\\/\p{Cc}]/u.test(name);
}

/** 按目标目录串行发布技能快照；复制失败保留旧目录，不复制符号链接。 */
export async function writeDirectorySnapshot(
  target: string,
  sources: readonly (readonly [name: string, directory: string])[],
): Promise<void> {
  requireAbsolute(target);
  for (const [name, directory] of sources) {
    requireAbsolute(directory);
    if (!isVisibleDirectoryName(name)) throw new Error('Invalid snapshot entry name');
  }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  // 锁放在目标旁边，避免目录替换删除锁；解析父目录，统一符号链接别名。
  const destination = path.join(await realpath(path.dirname(target)), path.basename(target));
  const release = await lockfile.lock(destination, {
    realpath: false,
    retries: { retries: 30, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    await installPrivateDirectory(destination, async (payload) => {
      for (const [name, directory] of sources)
        await cp(directory, path.join(payload, name), { recursive: true, filter: noLinks });
    });
  } finally {
    await release();
  }
}
type CopySource = readonly [name: string, directory: string, version: string, required: boolean];

/**
 * Keep `target` holding copies of the named source directories without rebuilding it. A manifest
 * beside `target` records the placed versions; only changed or missing entries are copied, a few
 * at a time, staged beside the target and swapped in, as copy-on-write clones where supported.
 * `ready` settles once stale entries are removed and the required entries are in place; `done`
 * once the rest is copied and the manifest is current. Links are not copied.
 */
export function syncDirectoryCopies(
  target: string,
  sources: readonly CopySource[],
  observe: <T>(
    stage: string,
    work: () => Promise<T>,
    counts?: Record<string, number>,
  ) => Promise<T> = (_stage, work) => work(),
  managedOnly = false,
): { ready: Promise<void>; done: Promise<void> } {
  requireAbsolute(target);
  for (const [name, directory] of sources) {
    requireAbsolute(directory);
    if (!isVisibleDirectoryName(name)) throw new Error('Invalid snapshot entry name');
  }
  const locked = (async () => {
    const parent = path.dirname(target);
    const destination = await observe('prepare_directory', async () => {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      // Serialize aliases of the same directory through the same cross-process lock.
      return path.join(await realpath(parent), path.basename(target));
    });
    const release = await observe('lock', () =>
      lockfile.lock(destination, {
        realpath: false,
        retries: { retries: 30, minTimeout: 20, maxTimeout: 100 },
      }),
    );
    return { destination, release };
  })();
  const counts = { matched: 0, unrecorded: 0, versionChanged: 0, missingDirectory: 0 };
  const state = locked.then(({ destination }) =>
    observe(
      'manifest',
      async () => {
        const manifest = `${destination}.manifest.json`;
        const text = await readOptionalTextFile(manifest);
        const placed = placedVersions(text, manifest);
        await mkdir(destination, { recursive: true, mode: 0o700 });
        const present = new Set(await readdir(destination));
        const wanted = new Set(sources.map(([name]) => name));
        const next = JSON.stringify(sources.map(([name, , version]) => [name, version]));
        return {
          destination,
          manifest,
          // A missing copy is placed again, so a deleted target recovers on the next placement.
          changed: sources.filter(([name, , version]) => {
            const reason = !placed.has(name)
              ? 'unrecorded'
              : placed.get(name) !== version
                ? 'versionChanged'
                : !present.has(name)
                  ? 'missingDirectory'
                  : 'matched';
            counts[reason]++;
            return reason !== 'matched';
          }),
          stale: [...present].filter(
            (name) => !wanted.has(name) && (!managedOnly || placed.has(name)),
          ),
          next: next === text ? undefined : next,
        };
      },
      counts,
    ),
  );
  const copy = async (destination: string, entries: readonly CopySource[]) => {
    const staging = `${destination}.staging`;
    let index = 0;
    // A few copies at a time keep a large first placement from flooding the disk.
    await Promise.all(
      Array.from({ length: Math.min(4, entries.length) }, async () => {
        while (index < entries.length) {
          const [name, directory, , required] = entries[index++]!;
          const time = <T>(
            stage: string,
            work: () => Promise<T>,
            counts?: Record<string, number>,
          ) => (required ? observe('builtin.' + name + '.' + stage, work, counts) : work());
          const staged = path.join(staging, name);
          await time('clear_staging', () => rm(staged, { recursive: true, force: true }));
          const progress = { filesSeen: 0, statMs: 0 };
          let totalStatMs = 0;
          await time(
            'copy',
            () =>
              cp(directory, staged, {
                recursive: true,
                filter: required
                  ? async (source) => {
                      const start = performance.now();
                      const entry = await lstat(source);
                      totalStatMs += performance.now() - start;
                      progress.statMs = Math.round(totalStatMs);
                      if (entry.isFile()) progress.filesSeen++;
                      return !entry.isSymbolicLink();
                    }
                  : noLinks,
                mode: constants.COPYFILE_FICLONE,
              }),
            progress,
          );
          // The previous copy stays usable until the new one is complete.
          const skill = path.join(destination, name);
          await time('remove_previous', () => rm(skill, { recursive: true, force: true }));
          await time('publish', () => rename(staged, skill));
        }
      }),
    );
  };
  const ready = state.then(async ({ destination, changed, stale }) => {
    await observe(
      'remove_stale',
      async () => {
        for (const name of stale)
          await rm(path.join(destination, name), { recursive: true, force: true });
      },
      { stale: stale.length },
    );
    await copy(
      destination,
      changed.filter(([, , , required]) => required),
    );
  });
  const done = ready
    .then(async () => {
      const { destination, manifest, changed, next } = await state;
      const background = changed.filter(([, , , required]) => !required);
      await observe('background_copy', () => copy(destination, background), {
        skills: background.length,
      });
      if (changed.length) await rm(`${destination}.staging`, { recursive: true, force: true });
      if (next === undefined) return;
      await observe('write_manifest', async () => {
        await writeFile(`${manifest}.tmp`, next, { mode: 0o600 });
        await rename(`${manifest}.tmp`, manifest);
      });
    })
    .finally(() =>
      locked.then(
        ({ release }) => release(),
        () => undefined,
      ),
    );
  return { ready, done };
}

/** An unreadable manifest only costs a fresh copy of every entry, so it is not fatal. */
function placedVersions(text: string | null, manifest: string): Map<string, string> {
  if (text === null) return new Map();
  try {
    return new Map(JSON.parse(text) as [string, string][]);
  } catch {
    console.warn(`Ignoring unreadable placement manifest ${manifest}`);
    return new Map();
  }
}

async function noLinks(source: string): Promise<boolean> {
  return !(await lstat(source)).isSymbolicLink();
}

/** Remove a directory tree; a missing directory is already removed. */
export async function removeDirectory(directory: string): Promise<void> {
  requireAbsolute(directory);
  await rm(directory, { recursive: true, force: true });
}

/** Direct regular filenames, skipping symlinks. Used for application crash reports. */
export async function listRegularFiles(directory: string): Promise<string[]> {
  requireAbsolute(directory);
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Explicit user-selected project directory; never creates missing ancestors. */
export async function projectDirectory(directory: string, newName?: string): Promise<string> {
  requireAbsolute(directory);
  const parent = await realpath(directory);
  if (!(await stat(parent)).isDirectory()) throw new Error('Project path must be a directory');
  if (newName === undefined) return parent;
  if (!newName.trim() || newName === '.' || newName === '..' || /[\\/\0]/.test(newName))
    throw new Error('Invalid project directory name');
  const target = path.join(parent, newName);
  await mkdir(target, { mode: 0o700 });
  return target;
}
