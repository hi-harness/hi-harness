import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createPrivateFile } from './private-stream.js';

const bootTime = Math.trunc(performance.timeOrigin);
const claimName = /^([1-9]\d*)-([1-9]\d*)-[a-f0-9-]{36}$/;

function isLiveOwner(pid: number, startedAt: number) {
  if (pid === process.pid) return startedAt === bootTime;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A PID with unknown ownership is conservatively considered live.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Create and canonicalize a trusted local service directory. */
export async function preparePrivateDirectory(directory: string): Promise<string> {
  if (!isAbsolute(directory)) throw new Error('Private directory must be absolute');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return realpath(directory);
}

async function assertCanonicalPrivateDirectory(directory: string): Promise<void> {
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    (process.platform !== 'win32' &&
      (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) ||
    (await realpath(directory)) !== directory
  )
    throw new Error('Expected a canonical private directory');
}

/** Resolve the parent and verify that the final component is an owned private directory. */
export async function resolvePrivateDirectory(
  directory: string,
  options: { create?: boolean } = {},
): Promise<string> {
  if (!isAbsolute(directory)) throw new Error('Private directory must be absolute');
  const requested = resolve(directory);
  const parent = options.create
    ? await preparePrivateDirectory(dirname(requested))
    : await realpath(dirname(requested));
  const location = join(parent, basename(requested));
  if (options.create) {
    await mkdir(location, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  await assertCanonicalPrivateDirectory(location);
  return location;
}

/** Include every entry so callers can reject unexpected files, directories and links. */
export async function listPrivateDirectoryEntries(directory: string): Promise<string[]> {
  if (!isAbsolute(directory)) throw new Error('Private directory must be absolute');
  await assertCanonicalPrivateDirectory(directory);
  return readdir(directory);
}

/** Hold a process lifetime claim without expiration during long synchronous work. */
export async function acquirePrivateProcessOwner(path: string): Promise<() => Promise<void>> {
  const directory = await preparePrivateDirectory(path);
  const name = `${process.pid}-${bootTime}-${randomUUID()}`;
  const marker = join(directory, name);
  const release = () => rm(marker, { force: true });
  const claim = await createPrivateFile(marker);
  try {
    await claim.close();
    // Every contender publishes before checking, so two overlapping claims cannot both win.
    for (const entry of await readdir(directory)) {
      if (entry === name) continue;
      const owner = claimName.exec(entry);
      if (!owner || isLiveOwner(Number(owner[1]), Number(owner[2])))
        throw new Error('private_process_owner_in_use');
      await rm(join(directory, entry), { force: true });
    }
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}
