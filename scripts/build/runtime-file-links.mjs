import { constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Keep deployed package contents independent of later workspace builds. */
export async function detachRuntimeFileLinks(directory) {
  const scratch = await mkdtemp(join(dirname(directory), '.hh-runtime-copy-'));
  const detached = join(scratch, 'detached');

  async function walk(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) {
        await walk(file);
      } else if (entry.isFile()) {
        const stat = await lstat(file);
        if (!stat.isFile() || stat.nlink < 2) continue;
        await copyFile(file, detached, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        await rename(detached, file);
      }
    }
  }

  try {
    await walk(directory);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
