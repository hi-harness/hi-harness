import { open, realpath, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

/** Only call after matching a resource against a trusted package's manifest allowlist. */
export async function readPackageAsset(root: string, relativePath: string): Promise<Uint8Array> {
  if (
    !path.isAbsolute(root) ||
    !/^[a-zA-Z0-9_./-]+$/.test(relativePath) ||
    relativePath.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('Invalid package asset path');
  const base = await realpath(root);
  let component = base;
  let entryStat;
  for (const part of relativePath.split('/')) {
    component = path.join(component, part);
    entryStat = await lstat(component);
    if (entryStat.isSymbolicLink()) throw new Error('Package assets cannot be symlinks');
  }
  if (entryStat?.isDirectory())
    throw Object.assign(new Error('Package asset cannot be a directory'), { code: 'EISDIR' });
  const resolved = await realpath(path.join(base, relativePath));
  if (!resolved.startsWith(base + path.sep)) throw new Error('Package asset escapes its root');
  const file = await open(
    resolved,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stat = await file.stat();
    if (stat.isDirectory())
      throw Object.assign(new Error('Package asset cannot be a directory'), { code: 'EISDIR' });
    const limit = 8 * 1024 * 1024;
    if (!stat.isFile() || stat.size > limit) throw new Error('Invalid package asset size');
    const bytes = Buffer.alloc(Math.min(stat.size + 1, limit + 1));
    let length = 0;
    while (length < bytes.length) {
      const read = await file.read(bytes, length, bytes.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length !== stat.size) throw new Error('Package asset changed during read');
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}
