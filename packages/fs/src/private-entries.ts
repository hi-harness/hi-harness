import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isVisibleDirectoryName } from './local.js';

/** 同一批技能目录和清单一起准备；调用方负责串行化同一根目录的写入。 */
export async function publishPrivateEntries(
  root: string,
  prepare: (staging: string) => Promise<readonly string[]>,
  beforePublish?: () => Promise<void | (() => Promise<void>)>,
): Promise<void> {
  if (!isAbsolute(root)) throw new Error('Destination must be absolute');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(root, '.publish-'));
  const staging = join(scratch, 'next');
  const backup = join(scratch, 'previous');
  let cleanup = true;
  try {
    await mkdir(staging, { mode: 0o700 });
    const removals = new Set(await prepare(staging));
    const entries = await readdir(staging, { withFileTypes: true });
    const key = (name: string) => name.normalize().toLowerCase();
    const affected = new Set(entries.map((entry) => key(entry.name)));
    if (affected.size !== entries.length) throw new Error('Conflicting publication entry names');
    for (const name of [...entries.map((entry) => entry.name), ...removals]) {
      // 隐藏文件可作为清单；隐藏目录保留给暂存和恢复。
      if (!isVisibleDirectoryName(name.startsWith('.') ? name.slice(1) : name))
        throw new Error('Invalid publication entry name');
    }
    const previous = (await readdir(root, { withFileTypes: true })).filter(
      (entry) => affected.has(key(entry.name)) || removals.has(entry.name),
    );
    for (const entry of [...entries, ...previous]) {
      if (!entry.isFile() && !(entry.isDirectory() && !entry.name.startsWith('.')))
        throw new Error('Invalid publication entry type');
    }

    await mkdir(backup, { mode: 0o700 });
    const moved: [from: string, to: string][] = [];
    async function move(from: string, to: string) {
      await rename(from, to);
      moved.push([from, to]);
    }
    let undo: void | (() => Promise<void>) = undefined;
    try {
      for (const { name } of previous) await move(join(root, name), join(backup, name));
      undo = await beforePublish?.();
      // 先发布目录，再发布指向它们的清单。
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()));
      for (const { name } of entries) await move(join(staging, name), join(root, name));
    } catch (error) {
      const failures: unknown[] = [];
      try {
        await undo?.();
      } catch (undoError) {
        failures.push(undoError);
      }
      for (const [from, to] of moved.reverse()) {
        try {
          await rename(to, from);
        } catch (restoreError) {
          failures.push(restoreError);
        }
      }
      if (failures.length) {
        cleanup = false;
        throw new AggregateError([error, ...failures], 'Publication rollback failed: ' + scratch);
      }
      throw error;
    }
  } finally {
    if (cleanup) await rm(scratch, { recursive: true, force: true });
  }
}
