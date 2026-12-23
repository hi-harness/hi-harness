import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readPrivateBytesFile } from './private-files.js';
import { installPrivateDirectory } from './private-install.js';

export interface PackageFile {
  path: string;
  sha256: string;
  executable?: boolean | undefined;
}

/** Use the same portable name on case-insensitive and case-sensitive systems. */
export function checkPackagePaths(files: readonly PackageFile[]) {
  const names = new Set<string>();
  for (const { path } of files) {
    const normalized = path.normalize().toLowerCase();
    if (
      names.has(normalized) ||
      path.length > 400 ||
      path
        .split('/')
        .some(
          (name) =>
            !name ||
            /[\\:*?"<>|\x00-\x1f]/u.test(name) ||
            /[. ]$/.test(name) ||
            /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) ||
            ['__proto__', 'constructor', 'prototype'].includes(name),
        )
    )
      throw new Error('invalid_package_path');
    names.add(normalized);
  }
}

async function checkParent(root: string) {
  const info = await lstat(dirname(root));
  if (!info.isDirectory()) throw Error('invalid_package_parent');
}

/** Only publish an exact, complete signed tree. No link or archive mode is inherited. */
export async function publishPackageTree(
  root: string,
  files: readonly PackageFile[],
  data: Record<string, Uint8Array>,
) {
  checkPackagePaths(files);
  if (files.length !== Object.keys(data).length) throw new Error('package_file_count');
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  await checkParent(root);
  await installPrivateDirectory(root, async (staging) => {
    for (const file of files) {
      const bytes = data[file.path];
      if (
        !(bytes instanceof Uint8Array) ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      )
        throw new Error('package_integrity_failed');
      const target = join(staging, file.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { flag: 'wx', mode: file.executable ? 0o700 : 0o600 });
    }
  });
}

export async function verifyPackageTree(root: string, files: readonly PackageFile[]) {
  checkPackagePaths(files);
  await checkParent(root);
  const queue: PackageFile[] = [];
  const expected = new Map(files.map((file) => [file.path, file]));
  if (!(await lstat(root)).isDirectory()) throw new Error('invalid_package_root');
  async function walk(prefix: string) {
    for (const dirent of await readdir(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + dirent.name;
      if (dirent.isDirectory()) {
        await walk(path + '/');
        continue;
      }
      const file = expected.get(path);
      if (!dirent.isFile() || !file) throw new Error('package_integrity_failed');
      queue.push(file);
      expected.delete(path);
    }
  }
  await walk('');
  if (expected.size) throw new Error('package_file_missing');
  // Bound concurrency and total bytes even when an installed file has been replaced.
  let remaining = 512 * 1024 * 1024;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let file = queue.pop(); file; file = queue.pop()) {
        const path = join(root, file.path);
        const info = await lstat(path);
        remaining -= info.size;
        if (
          remaining < 0 ||
          !info.isFile() ||
          info.nlink !== 1 ||
          (process.platform !== 'win32' && Boolean(info.mode & 0o111) !== Boolean(file.executable))
        )
          throw new Error('package_integrity_failed');
        const content = await readPrivateBytesFile(path, info.size);
        if (!content || createHash('sha256').update(content.bytes).digest('hex') !== file.sha256)
          throw new Error('package_integrity_failed');
      }
    }),
  );
}
